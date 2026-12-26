export function formatModuleOutput(moduleName, level, message, extra = null) {
  const normLevel = String(level || 'info').toUpperCase();
  const name = String(moduleName || 'module').trim();
  const msg = String(message || '').trim();
  
  let emoji = 'ℹ️';
  if (normLevel === 'SUCCESS') emoji = '✅';
  else if (normLevel === 'ERROR') emoji = '❌';
  else if (normLevel === 'WARNING') emoji = '⚠️';
  else if (normLevel === 'INFO') emoji = 'ℹ️';

  const extraStr = extra !== undefined && extra !== null 
    ? (typeof extra === 'string' ? extra : JSON.stringify(extra, null, 2)) 
    : '';

  // WhatsApp-native mobile-friendly layout without terminal box borders
  let output = `${emoji} *${normLevel}* · [${name}]\n${msg}`;
  if (extraStr) {
    output += `\n\n\`\`\`\n${extraStr}\n\`\`\``;
  }
  return output;
}

export function success(moduleName, message, extra) {
  return formatModuleOutput(moduleName, 'SUCCESS', message, extra);
}

export function error(moduleName, message, extra) {
  return formatModuleOutput(moduleName, 'ERROR', message, extra);
}

export function warning(moduleName, message, extra) {
  return formatModuleOutput(moduleName, 'WARNING', message, extra);
}

export function info(moduleName, message, extra) {
  return formatModuleOutput(moduleName, 'INFO', message, extra);
}
