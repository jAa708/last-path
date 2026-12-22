'use strict';

// Ignore comment lines and separators inside quoted header fields.
// Escaped quotes do not end the field. Never re-detect on a data row.
function delimiter(lines) {
  const counts = new Map([[',', 0], [';', 0], ['\t', 0]]);
  let quoted = false;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    if (!quoted && (!line.trim() || line.trimStart().startsWith('#'))) continue;
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (c === '"') {
        if (quoted && line[j + 1] === '"') j++;
        else quoted = !quoted;
      } else if (!quoted && counts.has(c)) counts.set(c, counts.get(c) + 1);
    }
    if (!quoted) break;
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}

function headerError(header) {
  const read = header.length > 180 ? header.slice(0, 177) + '...' : header;
  return 'The first line must be the header type,id,name,extra (comma, semicolon or tab). Read ' + JSON.stringify(read) + '.';
}

// In a semicolon file, extra may itself be a list of settings. Excel
// quotes it, but a pasted template can leave the semicolons unquoted.
function joinSettings(columns, fields, separator) {
  if (separator === ';' && columns.extra === 3 && columns.width === 4 && fields.length > 4) {
    fields.splice(3, fields.length - 3, fields.slice(3).join(';'));
  }
}

function serviceColumns(header) {
  const columns = {};
  for (const key of ['users', 'costPerHour', 'offHoursCostPerHour']) {
    const i = header.indexOf(key.toLowerCase());
    if (i >= 0) columns[key] = i;
  }
  return { width: header.length, settings: columns };
}

function csvRates(settings, columns, fields, separator) {
  for (const [key, index] of Object.entries(columns.settings || {})) {
    if (fields[index] && settings[key] == null) settings[key] = fields[index];
  }
  if (separator !== ';') return;
  for (const key of ['costPerHour', 'offHoursCostPerHour']) {
    if (typeof settings[key] !== 'string') continue;
    const value = settings[key].replace(/[$_\s]/g, '');
    if (/^(?:\d*|\d{1,3}(?:\.\d{3})+),\d+$/.test(value)) settings[key] = value.replaceAll('.', '').replace(',', '.');
  }
}

// CSV can contain line breaks inside a quoted name. Record the physical
// start line and resume at the next record after a malformed field.
function* csvRecords(text, onError, maxLines = Infinity) {
  const parts = text.split(/(\r\n|\n|\r)/);
  const count = (parts.length + 1) / 2;
  if (count > maxLines) {
    onError(null, 'The file has ' + count.toLocaleString('en-US') + ' lines. The limit is ' + maxLines.toLocaleString('en-US') + '.');
    return;
  }
  const separator = delimiter(parts);
  let header;
  for (let i = 0; i < parts.length; i += 2) {
    if (!parts[i].trim() || parts[i].trimStart().startsWith('#')) continue;
    const line = i / 2 + 1;
    const fields = [];
    const first = header == null;
    header ??= parts[i];
    let field = '';
    let inQuotes = false;
    let closed = false;
    let quoted = false;
    let error;
    for (;;) {
      const part = parts[i];
      for (let j = 0; j < part.length; j += 1) {
        const character = part[j];
        if (inQuotes) {
          if (character !== '"') field += character;
          else if (part[j + 1] === '"') { field += '"'; j += 1; }
          else { inQuotes = false; closed = true; }
        } else if (character === separator) {
          fields.push(closed ? field : field.trim());
          field = '';
          closed = false;
        } else if (closed) {
          if (character.trim()) error = 'Unexpected text after a closing quote.';
        } else if (character === '"') {
          if (field.trim()) error = 'Unexpected quote in an unquoted field.';
          field = '';
          quoted = true;
          inQuotes = true;
        } else field += character;
        if (error) break;
      }
      if (error || !inQuotes) break;
      if (i + 1 >= parts.length) { error = 'Unclosed double quote.'; break; }
      field += parts[i + 1];
      i += 2;
    }
    if (error) {
      const message = first ? headerError(header) + ' ' + error : error;
      if (onError(error === 'Unclosed double quote.' ? line : i / 2 + 1, message) === false) return;
    } else yield { line, header, separator, fields: [...fields, closed ? field : field.trim()], quoted };
  }
}

module.exports = { csvRecords, headerError, serviceColumns, csvRates, joinSettings };
