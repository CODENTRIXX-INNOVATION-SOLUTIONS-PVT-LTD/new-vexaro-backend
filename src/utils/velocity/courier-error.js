'use strict';

const UNAVAILABLE_MESSAGE = 'Courier service is temporarily unavailable. Please try again in a few minutes.';
const ACCESS_MESSAGE = 'Courier service is not available right now. Please contact support.';

const MAX_REASON_LENGTH = 200;

// Text that means nothing to a merchant: HTML pages, JSON, codes, internals.
const TECHNICAL_PATTERNS = [
  /<[a-z!/][^>]*>/i,
  /^\s*[{[]/,
  /^[A-Z0-9_:-]+$/,
  /^Velocity /i,
  /bad gateway|gateway time-?out|internal server error|status code \d+/i,
  /credentials|token|unauthori[sz]ed|UID not found/i,
];

/** Returns Velocity's own explanation when a merchant could understand it, else null. */
const readableReason = (value) => {
  if (typeof value !== 'string') return null;
  const reason = value.trim().replace(/\.+$/, '');
  if (!reason || reason.length > MAX_REASON_LENGTH) return null;
  return TECHNICAL_PATTERNS.some((pattern) => pattern.test(reason)) ? null : reason;
};

const reasonFrom = (err) => {
  const data = err.response?.data;
  if (data) {
    return [data.meta?.details, data.meta?.message, data.message, data]
      .map(readableReason)
      .find(Boolean) || null;
  }
  // Plain Errors carry Velocity's message; TypeErrors etc. are our own bugs.
  return err.name === 'Error' ? readableReason(err.message) : null;
};

/**
 * Turns a failed Velocity call into an error whose message is safe to show to
 * merchants. Callers must log the raw failure first; it is not in the message.
 *
 * @param {Error} err     Axios error, or an Error holding Velocity's message
 * @param {string} action What failed, e.g. "Could not book the courier";
 *                        null when our own Velocity login failed
 */
const toCourierError = (err, action, statusCode = 502) => {
  if (err.isCourierError) return err;

  const status = err.response?.status;
  let message;
  if (status >= 500 || status === 429 || (!err.response && (err.isAxiosError || err.code))) {
    message = UNAVAILABLE_MESSAGE;
  } else if (!action || status === 401 || status === 403) {
    message = ACCESS_MESSAGE;
  } else {
    const reason = reasonFrom(err);
    message = reason ? `${action}: ${reason}.` : `${action}. Please check the details and try again.`;
  }

  return Object.assign(new Error(message), { statusCode, isCourierError: true });
};

module.exports = { toCourierError, UNAVAILABLE_MESSAGE, ACCESS_MESSAGE };
