/**
 * The module specifiers a published JavaScript or declaration file names,
 * read from code only: comments are removed with a small lexer that keeps
 * strings, template literals and regular expression literals intact.
 */
const { builtinModules } = require('node:module');

const REGEX_PRECEDERS = new Set([...'(,=:[!&|?{};+-*%<>~^']);
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'instanceof']);

/** `text` without its comments. Line breaks inside block comments are kept. */
function stripComments(text) {
  let out = '';
  let i = 0;
  let prev = ''; // last significant character
  let prevWord = '';
  const templates = []; // brace depth per open `${`
  let braces = 0;
  const push = (chunk) => {
    out += chunk;
  };
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      push(text.slice(i, stop).replace(/[^\n]/g, ''));
      push(' ');
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      push(text.slice(i, j + 1));
      i = j + 1;
      prev = c;
      prevWord = '';
      continue;
    }
    if (c === '`' || (c === '}' && templates.length > 0 && templates[templates.length - 1] === braces)) {
      if (c === '}') {
        templates.pop();
        braces--;
      }
      let j = i + 1;
      let opened = false;
      while (j < text.length) {
        if (text[j] === '\\') j += 2;
        else if (text[j] === '`') break;
        else if (text[j] === '$' && text[j + 1] === '{') {
          opened = true;
          break;
        } else j++;
      }
      if (opened) {
        push(text.slice(i, j + 2));
        templates.push(++braces);
        i = j + 2;
        prev = '{';
      } else {
        push(text.slice(i, j + 1));
        i = j + 1;
        prev = '`';
      }
      prevWord = '';
      continue;
    }
    if (c === '/') {
      const regexAllowed = prev === '' || REGEX_PRECEDERS.has(prev) || REGEX_KEYWORDS.has(prevWord);
      if (regexAllowed) {
        let j = i + 1;
        let inClass = false;
        while (j < text.length && text[j] !== '\n') {
          if (text[j] === '\\') j++;
          else if (text[j] === '[') inClass = true;
          else if (text[j] === ']') inClass = false;
          else if (text[j] === '/' && !inClass) break;
          j++;
        }
        push(text.slice(i, j + 1));
        i = j + 1;
        prev = '/';
        prevWord = '';
        continue;
      }
    }
    if (c === '{') braces++;
    if (c === '}') braces--;
    push(c);
    if (/[\w$]/.test(c)) {
      prevWord = /[\w$]/.test(text[i - 1] ?? '') ? prevWord + c : c;
    } else if (!/\s/.test(c)) {
      prevWord = '';
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}

const SPECIFIER_PATTERNS = [
  /\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  /\bimport\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  /^\s*(?:import|export)\b[^'"\n;]*?\bfrom\s*(['"])([^'"\n]+)\1/gm,
  /^\s*import\s*(['"])([^'"\n]+)\1/gm,
];
const REFERENCE_PATTERN = /^\s*\/\/\/\s*<reference\s+(?:types|path)=(['"])([^'"\n]+)\1/gm;

/** Every module specifier the file's code (or triple-slash reference) names. */
function specifiersOf(text) {
  const found = [];
  for (const match of text.matchAll(REFERENCE_PATTERN)) found.push(match[2]);
  const code = stripComments(text);
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of code.matchAll(pattern)) found.push(match[2]);
  }
  return found;
}

/** Built-ins, relative paths, the package itself, or one of `allowed` (regular expressions). */
function isAllowedSpecifier(specifier, selfName, allowed) {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return true;
  if (specifier.startsWith('node:') || builtinModules.includes(specifier)) return true;
  if (specifier === selfName || specifier.startsWith(`${selfName}/`)) return true;
  return allowed.some((pattern) => pattern.test(specifier));
}

module.exports = { stripComments, specifiersOf, isAllowedSpecifier };
