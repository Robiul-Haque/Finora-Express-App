import { Request, Response } from 'express';
import { TransactionModel } from '../models/Transaction.js';
import { AccountModel } from '../models/Account.js';
import { createTransactionSchema, updateTransactionSchema, getTransactionsQuerySchema } from '../validators/index.js';
import { Transaction } from '../types/index.js';
import { getAccountsInternal } from './accountsController.js';
import { catchAsync } from '../utils/catchAsync.js';
import { sendResponse } from '../utils/sendResponse.js';
import { AppError } from '../utils/AppError.js';
import { formatTransaction } from '../utils/formatters.js';
import { isSameDay, isSameMonth, calculateDeltas } from '../utils/transactionHelpers.js';

export const getTransactions = catchAsync(async (req: Request, res: Response) => {
  const queryParams = getTransactionsQuerySchema.parse(req.query);
  const { accountId, type, dateRange, startDate, endDate, sortBy, searchQuery, limit, offset } = queryParams;

  const filter: any = {};

  if (accountId && accountId !== 'all') {
    filter.accountId = accountId;
  }

  if (type && type !== 'all') {
    filter.type = type;
  }

  const now = new Date();
  if (dateRange === 'today') {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    filter.date = { $gte: startOfToday };
  } else if (dateRange === 'yesterday') {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    filter.date = { $gte: startOfYesterday, $lt: startOfToday };
  } else if (dateRange === 'this_week') {
    const startOfWeek = new Date(Date.now() - 7 * 86400000);
    filter.date = { $gte: startOfWeek };
  } else if (dateRange === 'this_month') {
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    filter.date = { $gte: startOfMonth };
  }

  if (startDate || endDate) {
    filter.date = filter.date || {};
    if (startDate) {
      filter.date.$gte = new Date(startDate);
    }
    if (endDate) {
      filter.date.$lte = new Date(endDate);
    }
  }

  if (searchQuery && searchQuery.trim()) {
    const escaped = searchQuery.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    filter.$or = [
      { accountNumber: regex },
      { accountName: regex },
      { recipientNumber: regex },
      { senderNumber: regex },
      { counterparty: regex },
      { note: regex },
    ];
  }

  let sortOptions: any = { date: -1 };
  if (sortBy === 'oldest') {
    sortOptions = { date: 1 };
  } else if (sortBy === 'amount_high') {
    sortOptions = { amount: -1 };
  } else if (sortBy === 'amount_low') {
    sortOptions = { amount: 1 };
  } else if (sortBy === 'profit_high') {
    sortOptions = { profit: -1 };
  }

  const docs = await TransactionModel.find(filter).sort(sortOptions).skip(offset).limit(limit).lean();
  const transactions: Transaction[] = docs.map(formatTransaction);

  sendResponse(res, { statusCode: 200, data: transactions });
});

export const createTransaction = catchAsync(async (req: Request, res: Response) => {
  const validated = createTransactionSchema.parse(req.body);
  const headerIdempotency = req.headers['x-idempotency-key'] as string | undefined;
  const clientTxId =
    validated.clientTxId ||
    headerIdempotency ||
    `tx_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

  // 1. Idempotency check
  const existingTx = await TransactionModel.findOne({
    $or: [{ clientTxId }, { _id: clientTxId }],
  }).lean();

  if (existingTx) {
    const accounts = await getAccountsInternal();
    sendResponse(res, {
      statusCode: 200,
      data: {
        transaction: formatTransaction(existingTx),
        updatedAccounts: accounts,
        idempotentReplay: true,
      },
    });
    return;
  }

  const targetAccount = await AccountModel.findById(validated.accountId).lean();
  if (!targetAccount) {
    throw new AppError('Selected account not found', 404);
  }

  const date = validated.date ? new Date(validated.date) : new Date();
  const isTxToday = isSameDay(date);
  const isTxThisMonth = isSameMonth(date);

  // bKash limit checks for Outflows / Send Money
  const isSendTx = validated.type === 'sm' || validated.type === 'send_money' || validated.type === 'send';
  if (isSendTx) {
    const accDailyLimit = typeof targetAccount.dailyLimit === 'number' ? targetAccount.dailyLimit : 50000;
    if (isTxToday) {
      const currentTodaySend = typeof targetAccount.todaySend === 'number' ? targetAccount.todaySend : 0;
      const remainingDaily = Math.max(0, accDailyLimit - currentTodaySend);
      if (validated.amount > remainingDaily) {
        throw new AppError(`Amount exceeds daily send limit. Remaining daily limit: ৳${remainingDaily.toLocaleString('en-US')}. Daily limit max is ৳${accDailyLimit.toLocaleString('en-US')}.`, 400);
      }
    } else if (validated.amount > accDailyLimit) {
      throw new AppError(`Amount exceeds maximum daily send limit of ৳${accDailyLimit.toLocaleString('en-US')}.`, 400);
    }

    const accMonthlyLimit = typeof targetAccount.monthlyLimit === 'number' ? targetAccount.monthlyLimit : 300000;
    if (isTxThisMonth) {
      const currentMonthlyUsed = typeof targetAccount.monthlyLimitUsed === 'number' ? targetAccount.monthlyLimitUsed : 0;
      const remainingMonthly = Math.max(0, accMonthlyLimit - currentMonthlyUsed);
      if (validated.amount > remainingMonthly) {
        throw new AppError(`Amount exceeds monthly send limit. Remaining monthly limit: ৳${remainingMonthly.toLocaleString('en-US')}. Monthly limit max is ৳${accMonthlyLimit.toLocaleString('en-US')}.`, 400);
      }
    } else if (validated.amount > accMonthlyLimit) {
      throw new AppError(`Amount exceeds maximum monthly limit of ৳${accMonthlyLimit.toLocaleString('en-US')}.`, 400);
    }
  }

  // bKash limit checks for Cash Out (Daily: ৳30,000, Monthly: ৳200,000)
  const isCashOutTx = validated.type === 'co' || validated.type === 'cash_out';
  if (isCashOutTx) {
    const DAILY_CASHOUT_LIMIT = 30000;
    const MONTHLY_CASHOUT_LIMIT = 200000;

    if (validated.amount > DAILY_CASHOUT_LIMIT) {
      throw new AppError(`Amount exceeds daily cash out limit of ৳${DAILY_CASHOUT_LIMIT.toLocaleString('en-US')}.`, 400);
    }

    if (isTxToday) {
      const startOfToday = new Date(date.getFullYear(), date.getMonth(), date.getDate());
      const endOfToday = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);

      const todayCODocs = await TransactionModel.find({
        accountId: validated.accountId,
        type: { $in: ['co', 'cash_out'] },
        date: { $gte: startOfToday, $lt: endOfToday },
      }).select('amount').lean();

      const todayCOTotal = todayCODocs.reduce((acc, doc) => acc + (doc.amount || 0), 0);
      const remainingDailyCO = Math.max(0, DAILY_CASHOUT_LIMIT - todayCOTotal);

      if (validated.amount > remainingDailyCO) {
        throw new AppError(`Amount exceeds remaining daily cash out limit. Remaining today: ৳${remainingDailyCO.toLocaleString('en-US')}. Daily limit max is ৳${DAILY_CASHOUT_LIMIT.toLocaleString('en-US')}.`, 400);
      }
    }

    if (isTxThisMonth) {
      const startOfMonth = new Date(date.getFullYear(), date.getMonth(), 1);
      const endOfMonth = new Date(date.getFullYear(), date.getMonth() + 1, 1);

      const monthCODocs = await TransactionModel.find({
        accountId: validated.accountId,
        type: { $in: ['co', 'cash_out'] },
        date: { $gte: startOfMonth, $lt: endOfMonth },
      }).select('amount').lean();

      const monthCOTotal = monthCODocs.reduce((acc, doc) => acc + (doc.amount || 0), 0);
      const remainingMonthlyCO = Math.max(0, MONTHLY_CASHOUT_LIMIT - monthCOTotal);

      if (validated.amount > remainingMonthlyCO) {
        throw new AppError(`Amount exceeds remaining monthly cash out limit. Remaining this month: ৳${remainingMonthlyCO.toLocaleString('en-US')}. Monthly limit max is ৳${MONTHLY_CASHOUT_LIMIT.toLocaleString('en-US')}.`, 400);
      }
    } else if (validated.amount > MONTHLY_CASHOUT_LIMIT) {
      throw new AppError(`Amount exceeds maximum monthly cash out limit of ৳${MONTHLY_CASHOUT_LIMIT.toLocaleString('en-US')}.`, 400);
    }
  }

  const id = clientTxId;

  const profitDelta = validated.profit !== undefined && validated.profit > 0
    ? validated.profit
    : (validated.margin !== undefined ? validated.margin : 0);

  const deltas = calculateDeltas(validated.type, validated.amount, validated.cost, profitDelta);

  const newDoc = await TransactionModel.create({
    _id: id,
    clientTxId,
    accountId: validated.accountId,
    accountNumber: validated.accountNumber,
    accountName: validated.accountName,
    type: validated.type,
    amount: validated.amount,
    margin: profitDelta,
    runningBalance: validated.runningBalance,
    counterparty: (validated.counterparty || validated.recipientNumber || validated.senderNumber) || undefined,
    recipientNumber: validated.recipientNumber || undefined,
    senderNumber: validated.senderNumber || undefined,
    cost: validated.cost,
    profit: profitDelta,
    date,
    note: validated.note || undefined,
    syncStatus: 'synced',
  });

  const isSend = validated.type === 'sm' || validated.type === 'send_money' || validated.type === 'send';
  const monthlyUsedDelta = (isSend && isTxThisMonth) ? validated.amount : 0;

  await AccountModel.findByIdAndUpdate(validated.accountId, {
    $inc: {
      balance: deltas.balanceDelta,
      todaySend: isTxToday ? deltas.sendDelta : 0,
      todayReceive: isTxToday ? deltas.receiveDelta : 0,
      todayProfit: isTxToday ? deltas.profitDelta : 0,
      totalMargin: deltas.profitDelta,
      monthlyLimitUsed: monthlyUsedDelta,
      remainingLimit: -monthlyUsedDelta,
    },
  });

  const accounts = await getAccountsInternal();

  sendResponse(res, {
    statusCode: 201,
    data: {
      transaction: formatTransaction(newDoc),
      updatedAccounts: accounts,
    },
  });
});

export const updateTransaction = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const validated = updateTransactionSchema.parse(req.body);

  const existingTx = await TransactionModel.findOne({
    $or: [{ _id: id }, { clientTxId: id }],
  });

  if (!existingTx) {
    throw new AppError('Transaction not found', 404);
  }

  // 1. Calculate previous deltas
  const oldProfit = typeof existingTx.profit === 'number'
    ? existingTx.profit
    : (typeof existingTx.margin === 'number' ? existingTx.margin : 0);
  const oldDeltas = calculateDeltas(existingTx.type, existingTx.amount, existingTx.cost, oldProfit);

  // 2. Compute updated values
  const newType = validated.type || existingTx.type;
  const newAmount = validated.amount !== undefined ? validated.amount : existingTx.amount;
  const newCost = validated.cost !== undefined ? validated.cost : (existingTx.cost || 0);
  const newProfit = validated.profit !== undefined
    ? validated.profit
    : (validated.margin !== undefined ? validated.margin : oldProfit);
  const newDeltas = calculateDeltas(newType, newAmount, newCost, newProfit);

  // bKash limit checks for Cash Out on update
  const isNewCashOut = newType === 'co' || newType === 'cash_out';
  if (isNewCashOut) {
    const DAILY_CASHOUT_LIMIT = 30000;
    const MONTHLY_CASHOUT_LIMIT = 200000;

    if (newAmount > DAILY_CASHOUT_LIMIT) {
      throw new AppError(`Amount exceeds daily cash out limit of ৳${DAILY_CASHOUT_LIMIT.toLocaleString('en-US')}.`, 400);
    }

    const targetDate = validated.date ? new Date(validated.date) : existingTx.date;
    const isUpdateTxToday = isSameDay(targetDate);
    const isUpdateTxThisMonth = isSameMonth(targetDate);

    if (isUpdateTxToday) {
      const startOfToday = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate());
      const endOfToday = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate() + 1);

      const todayCODocs = await TransactionModel.find({
        _id: { $ne: existingTx._id },
        accountId: existingTx.accountId,
        type: { $in: ['co', 'cash_out'] },
        date: { $gte: startOfToday, $lt: endOfToday },
      }).select('amount').lean();

      const todayCOTotal = todayCODocs.reduce((acc, doc) => acc + (doc.amount || 0), 0);
      const remainingDailyCO = Math.max(0, DAILY_CASHOUT_LIMIT - todayCOTotal);

      if (newAmount > remainingDailyCO) {
        throw new AppError(`Amount exceeds remaining daily cash out limit. Remaining today: ৳${remainingDailyCO.toLocaleString('en-US')}. Daily limit max is ৳${DAILY_CASHOUT_LIMIT.toLocaleString('en-US')}.`, 400);
      }
    }

    if (isUpdateTxThisMonth) {
      const startOfMonth = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1);
      const endOfMonth = new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 1);

      const monthCODocs = await TransactionModel.find({
        _id: { $ne: existingTx._id },
        accountId: existingTx.accountId,
        type: { $in: ['co', 'cash_out'] },
        date: { $gte: startOfMonth, $lt: endOfMonth },
      }).select('amount').lean();

      const monthCOTotal = monthCODocs.reduce((acc, doc) => acc + (doc.amount || 0), 0);
      const remainingMonthlyCO = Math.max(0, MONTHLY_CASHOUT_LIMIT - monthCOTotal);

      if (newAmount > remainingMonthlyCO) {
        throw new AppError(`Amount exceeds remaining monthly cash out limit. Remaining this month: ৳${remainingMonthlyCO.toLocaleString('en-US')}. Monthly limit max is ৳${MONTHLY_CASHOUT_LIMIT.toLocaleString('en-US')}.`, 400);
      }
    } else if (newAmount > MONTHLY_CASHOUT_LIMIT) {
      throw new AppError(`Amount exceeds maximum monthly cash out limit of ৳${MONTHLY_CASHOUT_LIMIT.toLocaleString('en-US')}.`, 400);
    }
  }

  // 3. Update transaction document fields
  if (validated.note !== undefined) existingTx.note = validated.note || undefined;
  if (validated.counterparty !== undefined) existingTx.counterparty = validated.counterparty || undefined;
  if (validated.recipientNumber !== undefined) existingTx.recipientNumber = validated.recipientNumber || undefined;
  if (validated.senderNumber !== undefined) existingTx.senderNumber = validated.senderNumber || undefined;
  if (validated.amount !== undefined) existingTx.amount = validated.amount;
  if (validated.cost !== undefined) existingTx.cost = validated.cost;
  if (validated.profit !== undefined) existingTx.profit = validated.profit;
  if (validated.margin !== undefined) existingTx.margin = validated.margin;
  if (validated.type !== undefined) existingTx.type = validated.type;
  if (validated.date !== undefined) existingTx.date = new Date(validated.date);

  await existingTx.save();

  // 4. Atomically adjust account balance and metrics with difference
  const balanceDiff = newDeltas.balanceDelta - oldDeltas.balanceDelta;
  const sendDiff = newDeltas.sendDelta - oldDeltas.sendDelta;
  const receiveDiff = newDeltas.receiveDelta - oldDeltas.receiveDelta;
  const profitDiff = newDeltas.profitDelta - oldDeltas.profitDelta;

  const oldIsSend = existingTx.type === 'sm' || existingTx.type === 'send_money' || existingTx.type === 'send';
  const newIsSend = newType === 'sm' || newType === 'send_money' || newType === 'send';
  const oldUsed = oldIsSend ? existingTx.amount : 0;
  const newUsed = newIsSend ? newAmount : 0;
  const usedDiff = newUsed - oldUsed;

  if (balanceDiff !== 0 || sendDiff !== 0 || receiveDiff !== 0 || profitDiff !== 0 || usedDiff !== 0) {
    await AccountModel.findByIdAndUpdate(existingTx.accountId, {
      $inc: {
        balance: balanceDiff,
        todaySend: sendDiff,
        todayReceive: receiveDiff,
        todayProfit: profitDiff,
        totalMargin: profitDiff,
        monthlyLimitUsed: usedDiff,
        remainingLimit: -usedDiff,
      },
    });
  }

  const accounts = await getAccountsInternal();

  sendResponse(res, {
    statusCode: 200,
    data: {
      transaction: formatTransaction(existingTx),
      updatedAccounts: accounts,
    },
  });
});

export const deleteTransaction = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;

  const tx = await TransactionModel.findOne({
    $or: [{ _id: id }, { clientTxId: id }],
  }).lean();

  if (!tx) {
    throw new AppError('Transaction not found', 404);
  }

  await TransactionModel.deleteOne({ _id: tx._id });

  const profit = typeof tx.profit === 'number'
    ? tx.profit
    : (typeof tx.margin === 'number' ? tx.margin : 0);
  const deltas = calculateDeltas(tx.type, tx.amount, tx.cost, profit);

  // Reverse previous transaction effect on account
  const isSendDel = tx.type === 'sm' || tx.type === 'send_money' || tx.type === 'send';
  const usedDeltaDel = isSendDel ? tx.amount : 0;

  await AccountModel.findByIdAndUpdate(tx.accountId, {
    $inc: {
      balance: -deltas.balanceDelta,
      todaySend: -deltas.sendDelta,
      todayReceive: -deltas.receiveDelta,
      todayProfit: -deltas.profitDelta,
      totalMargin: -deltas.profitDelta,
      monthlyLimitUsed: -usedDeltaDel,
      remainingLimit: usedDeltaDel,
    },
  });

  const accounts = await getAccountsInternal();

  sendResponse(res, {
    statusCode: 200,
    data: {
      deletedId: id,
      updatedAccounts: accounts,
    },
  });
});
