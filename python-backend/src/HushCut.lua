-- luacheck: push ignore
--[[
David Kolf's JSON module for Lua 5.1/5.2 (Version 2.5)
Rewritten as a self-contained local module.
--]]
local json = (function()
  -- Module options from original file are no longer needed here.
  -- lpeg will be used if available.

  -- Original source: http://dkolf.de/src/dkjson-lua.fsl/

  -- Copyright (C) 2010-2014 David Heiko Kolf
  --
  -- Permission is hereby granted, free of charge, to any person obtaining
  -- a copy of this software and associated documentation files (the
  -- "Software"), to deal in the Software without restriction, including
  -- without limitation the rights to use, copy, modify, merge, publish,
  -- distribute, sublicense, and/or sell copies of the Software, and to
  -- permit persons to whom the Software is furnished to do so, subject to
  -- the following conditions:
  --
  -- The above copyright notice and this permission notice shall be
  -- included in all copies or substantial portions of the Software.
  --
  -- THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
  -- EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
  -- MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
  -- NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS
  -- BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN
  -- ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
  -- CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
  -- SOFTWARE.

  -- Localized global dependencies for encapsulation
  local pairs, type, tostring, tonumber, getmetatable, setmetatable, rawset =
      pairs, type, tostring, tonumber, getmetatable, setmetatable, rawset
  local error, require, pcall, select = error, require, pcall, select
  local floor, huge = math.floor, math.huge
  local strrep, gsub, strsub, strbyte, strchar, strfind, strlen, strformat =
      string.rep, string.gsub, string.sub, string.byte, string.char,
      string.find, string.len, string.format
  local strmatch = string.match
  local concat = table.concat

  local _ENV = nil -- blocking globals in Lua 5.2

  local internal_json_module = { version = "dkjson 2.5" }

  pcall(function()
    -- Enable access to blocked metatables if debug library is available.
    local debmeta = require "debug".getmetatable
    if debmeta then getmetatable = debmeta end
  end)

  internal_json_module.null = setmetatable({}, {
    __tojson = function() return "null" end
  })

  local function isarray(tbl)
    local max, n, arraylen = 0, 0, 0
    for k, v in pairs(tbl) do
      if k == 'n' and type(v) == 'number' then
        arraylen = v
        if v > max then
          max = v
        end
      else
        if type(k) ~= 'number' or k < 1 or floor(k) ~= k then
          return false
        end
        if k > max then
          max = k
        end
        n = n + 1
      end
    end
    if max > 10 and max > arraylen and max > n * 2 then
      return false -- don't create an array with too many holes
    end
    return true, max
  end

  local escapecodes = {
    ["\""] = "\\\"",
    ["\\"] = "\\\\",
    ["\b"] = "\\b",
    ["\f"] = "\\f",
    ["\n"] = "\\n",
    ["\r"] = "\\r",
    ["\t"] = "\\t"
  }

  local function escapeutf8(uchar)
    local value = escapecodes[uchar]
    if value then
      return value
    end
    local a, b, c, d = strbyte(uchar, 1, 4)
    a, b, c, d = a or 0, b or 0, c or 0, d or 0
    if a <= 0x7f then
      value = a
    elseif 0xc0 <= a and a <= 0xdf and b >= 0x80 then
      value = (a - 0xc0) * 0x40 + b - 0x80
    elseif 0xe0 <= a and a <= 0xef and b >= 0x80 and c >= 0x80 then
      value = ((a - 0xe0) * 0x40 + b - 0x80) * 0x40 + c - 0x80
    elseif 0xf0 <= a and a <= 0xf7 and b >= 0x80 and c >= 0x80 and d >= 0x80 then
      value = (((a - 0xf0) * 0x40 + b - 0x80) * 0x40 + c - 0x80) * 0x40 + d - 0x80
    else
      return ""
    end
    if value <= 0xffff then
      return strformat("\\u%.4x", value)
    elseif value <= 0x10ffff then
      -- encode as UTF-16 surrogate pair
      value = value - 0x10000
      local highsur, lowsur = 0xD800 + floor(value / 0x400), 0xDC00 + (value % 0x400)
      return strformat("\\u%.4x\\u%.4x", highsur, lowsur)
    else
      return ""
    end
  end

  local function fsub(str, pattern, repl)
    if strfind(str, pattern) then
      return gsub(str, pattern, repl)
    else
      return str
    end
  end

  local function quotestring(value)
    value = fsub(value, "[%z\1-\31\"\\\127]", escapeutf8)
    if strfind(value, "[\194\216\220\225\226\239]") then
      value = fsub(value, "\194[\128-\159\173]", escapeutf8)
      value = fsub(value, "\216[\128-\132]", escapeutf8)
      value = fsub(value, "\220\143", escapeutf8)
      value = fsub(value, "\225\158[\180\181]", escapeutf8)
      value = fsub(value, "\226\128[\140-\143\168-\175]", escapeutf8)
      value = fsub(value, "\226\129[\160-\175]", escapeutf8)
      value = fsub(value, "\239\187\191", escapeutf8)
      value = fsub(value, "\239\191[\176-\191]", escapeutf8)
    end
    return "\"" .. value .. "\""
  end
  internal_json_module.quotestring = quotestring

  local function replace(str, o, n)
    local i, j = strfind(str, o, 1, true)
    if i then
      return strsub(str, 1, i - 1) .. n .. strsub(str, j + 1, -1)
    else
      return str
    end
  end

  local decpoint, numfilter

  local function updatedecpoint()
    decpoint = strmatch(tostring(0.5), "([^05+])")
    numfilter = "[^0-9%-%+eE" .. gsub(decpoint, "[%^%$%(%)%%%.%[%]%*%+%-%?]", "%%%0") .. "]+"
  end

  updatedecpoint()

  local function num2str(num)
    return replace(fsub(tostring(num), numfilter, ""), decpoint, ".")
  end

  local function str2num(str)
    local num = tonumber(replace(str, ".", decpoint))
    if not num then
      updatedecpoint()
      num = tonumber(replace(str, ".", decpoint))
    end
    return num
  end

  local function addnewline2(level, buffer, buflen)
    buffer[buflen + 1] = "\n"
    buffer[buflen + 2] = strrep("  ", level)
    buflen = buflen + 2
    return buflen
  end

  function internal_json_module.addnewline(state)
    if state.indent then
      state.bufferlen = addnewline2(state.level or 0,
        state.buffer, state.bufferlen or #(state.buffer))
    end
  end

  local encode2 -- forward declaration

  local function addpair(key, value, prev, indent, level, buffer, buflen, tables, globalorder, state)
    local kt = type(key)
    if kt ~= 'string' and kt ~= 'number' then
      return nil, "type '" .. kt .. "' is not supported as a key by JSON."
    end
    if prev then
      buflen = buflen + 1
      buffer[buflen] = ","
    end
    if indent then
      buflen = addnewline2(level, buffer, buflen)
    end
    buffer[buflen + 1] = quotestring(key)
    buffer[buflen + 2] = ":"
    return encode2(value, indent, level, buffer, buflen + 2, tables, globalorder, state)
  end

  local function appendcustom(res, buffer, state)
    local buflen = state.bufferlen
    if type(res) == 'string' then
      buflen = buflen + 1
      buffer[buflen] = res
    end
    return buflen
  end

  local function exception(reason, value, state, buffer, buflen, defaultmessage)
    defaultmessage = defaultmessage or reason
    local handler = state.exception
    if not handler then
      return nil, defaultmessage
    else
      state.bufferlen = buflen
      local ret, msg = handler(reason, value, state, defaultmessage)
      if not ret then return nil, msg or defaultmessage end
      return appendcustom(ret, buffer, state)
    end
  end

  function internal_json_module.encodeexception(reason, value, state, defaultmessage)
    return quotestring("<" .. defaultmessage .. ">")
  end

  encode2 = function(value, indent, level, buffer, buflen, tables, globalorder, state)
    local valtype = type(value)
    local valmeta = getmetatable(value)
    valmeta = type(valmeta) == 'table' and valmeta -- only tables
    local valtojson = valmeta and valmeta.__tojson
    if valtojson then
      if tables[value] then
        return exception('reference cycle', value, state, buffer, buflen)
      end
      tables[value] = true
      state.bufferlen = buflen
      local ret, msg = valtojson(value, state)
      if not ret then return exception('custom encoder failed', value, state, buffer, buflen, msg) end
      tables[value] = nil
      buflen = appendcustom(ret, buffer, state)
    elseif value == nil then
      buflen = buflen + 1
      buffer[buflen] = "null"
    elseif valtype == 'number' then
      local s
      if value ~= value or value >= huge or -value >= huge then
        s = "null"
      else
        s = num2str(value)
      end
      buflen = buflen + 1
      buffer[buflen] = s
    elseif valtype == 'boolean' then
      buflen = buflen + 1
      buffer[buflen] = value and "true" or "false"
    elseif valtype == 'string' then
      buflen = buflen + 1
      buffer[buflen] = quotestring(value)
    elseif valtype == 'table' then
      if tables[value] then
        return exception('reference cycle', value, state, buffer, buflen)
      end
      tables[value] = true
      level = level + 1
      local isa, n = isarray(value)
      if n == 0 and valmeta and valmeta.__jsontype == 'object' then
        isa = false
      end
      local msg
      if isa then -- JSON array
        buflen = buflen + 1
        buffer[buflen] = "["
        for i = 1, n do
          buflen, msg = encode2(value[i], indent, level, buffer, buflen, tables, globalorder, state)
          if not buflen then return nil, msg end
          if i < n then
            buflen = buflen + 1
            buffer[buflen] = ","
          end
        end
        buflen = buflen + 1
        buffer[buflen] = "]"
      else -- JSON object
        local prev = false
        buflen = buflen + 1
        buffer[buflen] = "{"
        local order = valmeta and valmeta.__jsonorder or globalorder
        if order then
          local used = {}
          n = #order
          for i = 1, n do
            local k = order[i]
            local v = value[k]
            if v then
              used[k] = true
              buflen, msg = addpair(k, v, prev, indent, level, buffer, buflen, tables, globalorder, state)
              prev = true
            end
          end
          for k, v in pairs(value) do
            if not used[k] then
              buflen, msg = addpair(k, v, prev, indent, level, buffer, buflen, tables, globalorder, state)
              if not buflen then return nil, msg end
              prev = true
            end
          end
        else -- unordered
          for k, v in pairs(value) do
            buflen, msg = addpair(k, v, prev, indent, level, buffer, buflen, tables, globalorder, state)
            if not buflen then return nil, msg end
            prev = true
          end
        end
        if indent then
          buflen = addnewline2(level - 1, buffer, buflen)
        end
        buflen = buflen + 1
        buffer[buflen] = "}"
      end
      tables[value] = nil
    else
      return exception('unsupported type', value, state, buffer, buflen,
        "type '" .. valtype .. "' is not supported by JSON.")
    end
    return buflen
  end

  function internal_json_module.encode(value, state)
    state = state or {}
    local oldbuffer = state.buffer
    local buffer = oldbuffer or {}
    state.buffer = buffer
    updatedecpoint()
    local ret, msg = encode2(value, state.indent, state.level or 0,
      buffer, state.bufferlen or 0, state.tables or {}, state.keyorder, state)
    if not ret then
      error(msg, 2)
    elseif oldbuffer == buffer then
      state.bufferlen = ret
      return true
    else
      state.bufferlen = nil
      state.buffer = nil
      return concat(buffer)
    end
  end

  local function loc(str, where)
    local line, pos, linepos = 1, 1, 0
    while true do
      pos = strfind(str, "\n", pos, true)
      if pos and pos < where then
        line = line + 1
        linepos = pos
        pos = pos + 1
      else
        break
      end
    end
    return "line " .. line .. ", column " .. (where - linepos)
  end

  local function unterminated(str, what, where)
    return nil, strlen(str) + 1, "unterminated " .. what .. " at " .. loc(str, where)
  end

  local function scanwhite(str, pos)
    while true do
      pos = strfind(str, "%S", pos)
      if not pos then return nil end
      local sub2 = strsub(str, pos, pos + 1)
      if sub2 == "\239\187" and strsub(str, pos + 2, pos + 2) == "\191" then
        pos = pos + 3
      elseif sub2 == "//" then
        pos = strfind(str, "[\n\r]", pos + 2)
        if not pos then return nil end
      elseif sub2 == "/*" then
        pos = strfind(str, "*/", pos + 2)
        if not pos then return nil end
        pos = pos + 2
      else
        return pos
      end
    end
  end

  local escapechars = {
    ["\""] = "\"",
    ["\\"] = "\\",
    ["/"] = "/",
    ["b"] = "\b",
    ["f"] = "\f",
    ["n"] = "\n",
    ["r"] = "\r",
    ["t"] = "\t"
  }

  local function unichar(value)
    if value < 0 then
      return nil
    elseif value <= 0x007f then
      return strchar(value)
    elseif value <= 0x07ff then
      return strchar(0xc0 + floor(value / 0x40),
        0x80 + (floor(value) % 0x40))
    elseif value <= 0xffff then
      return strchar(0xe0 + floor(value / 0x1000),
        0x80 + (floor(value / 0x40) % 0x40),
        0x80 + (floor(value) % 0x40))
    elseif value <= 0x10ffff then
      return strchar(0xf0 + floor(value / 0x40000),
        0x80 + (floor(value / 0x1000) % 0x40),
        0x80 + (floor(value / 0x40) % 0x40),
        0x80 + (floor(value) % 0x40))
    else
      return nil
    end
  end

  local function scanstring(str, pos)
    local lastpos = pos + 1
    local buffer, n = {}, 0
    while true do
      local nextpos = strfind(str, "[\"\\]", lastpos)
      if not nextpos then
        return unterminated(str, "string", pos)
      end
      if nextpos > lastpos then
        n = n + 1
        buffer[n] = strsub(str, lastpos, nextpos - 1)
      end
      if strsub(str, nextpos, nextpos) == "\"" then
        lastpos = nextpos + 1
        break
      else
        local escchar = strsub(str, nextpos + 1, nextpos + 1)
        local value
        if escchar == "u" then
          value = tonumber(strsub(str, nextpos + 2, nextpos + 5), 16)
          if value then
            local value2
            if 0xD800 <= value and value <= 0xDBff then
              if strsub(str, nextpos + 6, nextpos + 7) == "\\u" then
                value2 = tonumber(strsub(str, nextpos + 8, nextpos + 11), 16)
                if value2 and 0xDC00 <= value2 and value2 <= 0xDFFF then
                  value = (value - 0xD800) * 0x400 + (value2 - 0xDC00) + 0x10000
                else
                  value2 = nil
                end
              end
            end
            value = value and unichar(value)
            if value then
              if value2 then
                lastpos = nextpos + 12
              else
                lastpos = nextpos + 6
              end
            end
          end
        end
        if not value then
          value = escapechars[escchar] or escchar
          lastpos = nextpos + 2
        end
        n = n + 1
        buffer[n] = value
      end
    end
    if n == 1 then
      return buffer[1], lastpos
    elseif n > 1 then
      return concat(buffer), lastpos
    else
      return "", lastpos
    end
  end

  local scanvalue -- forward declaration

  local function scantable(what, closechar, str, startpos, nullval, objectmeta, arraymeta)
    local tbl, n = {}, 0
    local pos = startpos + 1
    if what == 'object' then
      setmetatable(tbl, objectmeta)
    else
      setmetatable(tbl, arraymeta)
    end
    while true do
      pos = scanwhite(str, pos)
      if not pos then return unterminated(str, what, startpos) end
      local char = strsub(str, pos, pos)
      if char == closechar then
        return tbl, pos + 1
      end
      local val1, err
      val1, pos, err = scanvalue(str, pos, nullval, objectmeta, arraymeta)
      if err then return nil, pos, err end
      pos = scanwhite(str, pos)
      if not pos then return unterminated(str, what, startpos) end
      char = strsub(str, pos, pos)
      if char == ":" then
        if val1 == nil then
          return nil, pos, "cannot use nil as table index (at " .. loc(str, pos) .. ")"
        end
        pos = scanwhite(str, pos + 1)
        if not pos then return unterminated(str, what, startpos) end
        local val2
        val2, pos, err = scanvalue(str, pos, nullval, objectmeta, arraymeta)
        if err then return nil, pos, err end
        tbl[val1] = val2
        pos = scanwhite(str, pos)
        if not pos then return unterminated(str, what, startpos) end
        char = strsub(str, pos, pos)
      else
        n = n + 1
        tbl[n] = val1
      end
      if char == "," then
        pos = pos + 1
      end
    end
  end

  scanvalue = function(str, pos, nullval, objectmeta, arraymeta)
    pos = pos or 1
    pos = scanwhite(str, pos)
    if not pos then
      return nil, strlen(str) + 1, "no valid JSON value (reached the end)"
    end
    local char = strsub(str, pos, pos)
    if char == "{" then
      return scantable('object', "}", str, pos, nullval, objectmeta, arraymeta)
    elseif char == "[" then
      return scantable('array', "]", str, pos, nullval, objectmeta, arraymeta)
    elseif char == "\"" then
      return scanstring(str, pos)
    else
      local pstart, pend = strfind(str, "^%-?[%d%.]+[eE]?[%+%-]?%d*", pos)
      if pstart then
        local number = str2num(strsub(str, pstart, pend))
        if number then
          return number, pend + 1
        end
      end
      pstart, pend = strfind(str, "^%a%w*", pos)
      if pstart then
        local name = strsub(str, pstart, pend)
        if name == "true" then
          return true, pend + 1
        elseif name == "false" then
          return false, pend + 1
        elseif name == "null" then
          return nullval, pend + 1
        end
      end
      return nil, pos, "no valid JSON value at " .. loc(str, pos)
    end
  end

  local function optionalmetatables(...)
    if select("#", ...) > 0 then
      return ...
    else
      return { __jsontype = 'object' }, { __jsontype = 'array' }
    end
  end

  function internal_json_module.decode(str, pos, nullval, ...)
    local objectmeta, arraymeta = optionalmetatables(...)
    return scanvalue(str, pos, nullval, objectmeta, arraymeta)
  end

  function internal_json_module.use_lpeg()
    local g = require("lpeg")

    if g.version() == "0.11" then
      error "due to a bug in LPeg 0.11, it cannot be used for JSON matching"
    end

    local pegmatch = g.match
    local P, S, R = g.P, g.S, g.R

    local function ErrorCall(str, pos, msg, state)
      if not state.msg then
        state.msg = msg .. " at " .. loc(str, pos)
        state.pos = pos
      end
      return false
    end

    local function Err(msg)
      return g.Cmt(g.Cc(msg) * g.Carg(2), ErrorCall)
    end

    local SingleLineComment = P "//" * (1 - S "\n\r") ^ 0
    local MultiLineComment = P "/*" * (1 - P "*/") ^ 0 * P "*/"
    local Space = (S " \n\r\t" + P "\239\187\191" + SingleLineComment + MultiLineComment) ^ 0

    local PlainChar = 1 - S "\"\\\n\r"
    local EscapeSequence = (P "\\" * g.C(S "\"\\/bfnrt" + Err "unsupported escape sequence")) / escapechars
    local HexDigit = R("09", "af", "AF")
    local function UTF16Surrogate(match, pos, high, low)
      high, low = tonumber(high, 16), tonumber(low, 16)
      if 0xD800 <= high and high <= 0xDBff and 0xDC00 <= low and low <= 0xDFFF then
        return true, unichar((high - 0xD800) * 0x400 + (low - 0xDC00) + 0x10000)
      else
        return false
      end
    end
    local function UTF16BMP(hex)
      return unichar(tonumber(hex, 16))
    end
    local U16Sequence = (P "\\u" * g.C(HexDigit * HexDigit * HexDigit * HexDigit))
    local UnicodeEscape = g.Cmt(U16Sequence * U16Sequence, UTF16Surrogate) + U16Sequence / UTF16BMP
    local Char = UnicodeEscape + EscapeSequence + PlainChar
    local String = P "\"" * g.Cs(Char ^ 0) * (P "\"" + Err "unterminated string")
    local Integer = P "-" ^ (-1) * (P "0" + (R "19" * R "09" ^ 0))
    local Fractal = P "." * R "09" ^ 0
    local Exponent = (S "eE") * (S "+-") ^ (-1) * R "09" ^ 1
    local Number = (Integer * Fractal ^ (-1) * Exponent ^ (-1)) / str2num
    local Constant = P "true" * g.Cc(true) + P "false" * g.Cc(false) + P "null" * g.Carg(1)
    local SimpleValue = Number + String + Constant
    local ArrayContent, ObjectContent

    local function parsearray(str, pos, nullval, state)
      local obj, cont
      local npos
      local t, nt = {}, 0
      repeat
        obj, cont, npos = pegmatch(ArrayContent, str, pos, nullval, state)
        if not npos then break end
        pos = npos
        nt = nt + 1
        t[nt] = obj
      until cont == 'last'
      return pos, setmetatable(t, state.arraymeta)
    end

    local function parseobject(str, pos, nullval, state)
      local obj, key, cont
      local npos
      local t = {}
      repeat
        key, obj, cont, npos = pegmatch(ObjectContent, str, pos, nullval, state)
        if not npos then break end
        pos = npos
        t[key] = obj
      until cont == 'last'
      return pos, setmetatable(t, state.objectmeta)
    end

    local Array = P "[" * g.Cmt(g.Carg(1) * g.Carg(2), parsearray) * Space * (P "]" + Err "']' expected")
    local Object = P "{" * g.Cmt(g.Carg(1) * g.Carg(2), parseobject) * Space * (P "}" + Err "'}' expected")
    local Value = Space * (Array + Object + SimpleValue)
    local ExpectedValue = Value + Space * Err "value expected"
    ArrayContent = Value * Space * (P "," * g.Cc 'cont' + g.Cc 'last') * g.Cp()
    local Pair = g.Cg(Space * String * Space * (P ":" + Err "colon expected") * ExpectedValue)
    ObjectContent = Pair * Space * (P "," * g.Cc 'cont' + g.Cc 'last') * g.Cp()
    local DecodeValue = ExpectedValue * g.Cp()

    function internal_json_module.decode(str, pos, nullval, ...)
      local state = {}
      state.objectmeta, state.arraymeta = optionalmetatables(...)
      local obj, retpos = pegmatch(DecodeValue, str, pos, nullval, state)
      if state.msg then
        return nil, state.pos, state.msg
      else
        return obj, retpos
      end
    end

    internal_json_module.use_lpeg = function() return internal_json_module end
    internal_json_module.using_lpeg = true
    return internal_json_module
  end

  -- Always try using lpeg if available
  pcall(internal_json_module.use_lpeg)

  return internal_json_module
end)()
-- luacheck: pop


local ffi = require("ffi")
local bit = require("bit")

ffi.cdef [[
    unsigned long GetLastError();
    int MultiByteToWideChar(
        unsigned int CodePage,
        unsigned long dwFlags,
        const char* lpMultiByteStr,
        int cbMultiByte,
        wchar_t* lpWideCharStr,
        int cchWideChar
    );
    typedef void* HANDLE;
    typedef unsigned long DWORD;
    typedef int BOOL;
    typedef const wchar_t* LPCWSTR;

    typedef struct _SECURITY_ATTRIBUTES {
        DWORD nLength;
        void* lpSecurityDescriptor;
        BOOL  bInheritHandle;
    } SECURITY_ATTRIBUTES;

    typedef struct _STARTUPINFOW {
        DWORD cb;
        LPCWSTR lpReserved;
        LPCWSTR lpDesktop;
        LPCWSTR lpTitle;
        DWORD dwX;
        DWORD dwY;
        DWORD dwXSize;
        DWORD dwYSize;
        DWORD dwXCountChars;
        DWORD dwYCountChars;
        DWORD dwFillAttribute;
        DWORD dwFlags;
        unsigned short wShowWindow;
        unsigned short cbReserved2;
        unsigned char* lpReserved2;
        HANDLE hStdInput;
        HANDLE hStdOutput;
        HANDLE hStdError;
    } STARTUPINFOW;

    typedef struct _PROCESS_INFORMATION {
        HANDLE hProcess;
        HANDLE hThread;
        DWORD dwProcessId;
        DWORD dwThreadId;
    } PROCESS_INFORMATION;

    void Sleep(DWORD dwMilliseconds);
    BOOL CreatePipe(HANDLE* hReadPipe, HANDLE* hWritePipe,
                    SECURITY_ATTRIBUTES* lpPipeAttributes, DWORD nSize);
    BOOL SetHandleInformation(HANDLE hObject, DWORD dwMask, DWORD dwFlags);
    BOOL CloseHandle(HANDLE hObject);
    BOOL ReadFile(HANDLE hFile, void* lpBuffer, DWORD nNumberOfBytesToRead,
                  DWORD* lpNumberOfBytesRead, void* lpOverlapped);
    BOOL CreateProcessW(LPCWSTR, wchar_t*, void*, void*, BOOL, DWORD,
                        void*, LPCWSTR, STARTUPINFOW*, PROCESS_INFORMATION*);
    HANDLE CreateFileW(LPCWSTR, DWORD, DWORD, SECURITY_ATTRIBUTES*, DWORD, DWORD, HANDLE);
]]

local CP_UTF8              = 65001
local GENERIC_READ         = 0x80000000
local FILE_SHARE_READ      = 0x00000001
local OPEN_EXISTING        = 3
local CREATE_NO_WINDOW     = 0x08000000
local DETACHED_PROCESS     = 0x00000008
local STARTF_USESTDHANDLES = 0x00000100
local HANDLE_FLAG_INHERIT  = 0x00000001

-- UTF-16 helper
local function utf8_to_utf16(str)
  if not str then return nil end
  -- Determine buffer size needed
  local size = ffi.C.MultiByteToWideChar(CP_UTF8, 0, str, -1, nil, 0)
  if size == 0 then error("MultiByteToWideChar size calculation failed. Error: " .. ffi.C.GetLastError()) end

  local buf = ffi.new("wchar_t[?]", size)
  -- Perform the conversion
  local result = ffi.C.MultiByteToWideChar(CP_UTF8, 0, str, -1, buf, size)
  if result == 0 then error("MultiByteToWideChar conversion failed. Error: " .. ffi.C.GetLastError()) end

  return buf
end

-- popen_hidden: returns an object with :read("*a") and :close()
local function popen_hidden_windows(cmdline)
  local sa = ffi.new("SECURITY_ATTRIBUTES"); sa.nLength = ffi.sizeof(sa); sa.bInheritHandle = 1
  local hRead, hWrite = ffi.new("HANDLE[1]"), ffi.new("HANDLE[1]")
  if ffi.C.CreatePipe(hRead, hWrite, sa, 0) == 0 then error("CreatePipe failed") end
  ffi.C.SetHandleInformation(hRead[0], HANDLE_FLAG_INHERIT, 0)
  local hReadNul = ffi.C.CreateFileW(utf8_to_utf16("NUL"), GENERIC_READ, FILE_SHARE_READ, sa, OPEN_EXISTING, 0, nil)
  if hReadNul == ffi.cast("HANDLE", -1) then error("CreateFileW for NUL failed") end

  local si = ffi.new("STARTUPINFOW"); si.cb = ffi.sizeof(si)
  si.dwFlags = STARTF_USESTDHANDLES
  si.hStdInput, si.hStdOutput, si.hStdError = hReadNul, hWrite[0], hWrite[0]

  local pi = ffi.new("PROCESS_INFORMATION")
  local creation_flags = bit.bor(CREATE_NO_WINDOW, DETACHED_PROCESS)
  local ok = ffi.C.CreateProcessW(nil, utf8_to_utf16(cmdline), nil, nil, true, creation_flags, nil, nil, si, pi)

  ffi.C.SetHandleInformation(hWrite[0], HANDLE_FLAG_INHERIT, 0)
  ffi.C.CloseHandle(hReadNul); ffi.C.CloseHandle(hWrite[0])
  if ok == 0 then
    ffi.C.CloseHandle(hRead[0]); error("CreateProcessW failed")
  end
  ffi.C.CloseHandle(pi.hProcess); ffi.C.CloseHandle(pi.hThread)

  local handle_obj = {}; local read_pipe = hRead[0]
  function handle_obj:lines()
    local buffer = ""
    return function()
      while true do
        local pos = buffer:find("\n", 1, true)
        if pos then
          local line = buffer:sub(1, pos - 1); buffer = buffer:sub(pos + 1)
          return line:gsub("\r$", "")
        else
          local buf, bytesRead = ffi.new("char[4096]"), ffi.new("DWORD[1]")
          local success = ffi.C.ReadFile(read_pipe, buf, 4096, bytesRead, nil)
          local chunk = (success ~= 0 and bytesRead[0] > 0) and ffi.string(buf, bytesRead[0]) or nil
          if chunk then
            buffer = buffer .. chunk
          else
            if #buffer > 0 then
              local last = buffer; buffer = ""; return last:gsub("\r$", "")
            else
              return nil
            end
          end
        end
      end
    end
  end

  function handle_obj:close() ffi.C.CloseHandle(read_pipe) end

  return handle_obj
end

local function popen_hidden(cmd, os_type)
  if os_type == "Windows" then
    -- use the FFI-based implementation we built
    return popen_hidden_windows(cmd) -- the CreateProcessW + pipe version
  else
    -- just use normal io.popen on Linux/macOS
    return io.popen(cmd)
  end
end

local function execute_hidden_with_env(cmdline, env_vars)
  local final_cmdline = cmdline

  -- If environment variables are provided, construct a new command line.
  -- This will look like: cmd /c "set VAR1=VAL1 && set VAR2=VAL2 && original_command"
  if env_vars then
    local set_commands = {}
    for k, v in pairs(env_vars) do
      -- Note: This quoting is basic. It will fail if the value contains quotes.
      -- Per your request, this is simplified for values without special characters.
      table.insert(set_commands, "set " .. k .. "=" .. v)
    end
    final_cmdline = 'cmd /c "' .. table.concat(set_commands, " && ") .. " && " .. cmdline .. '"'
  end

  local si = ffi.new("STARTUPINFOW")
  si.cb = ffi.sizeof(si)
  local pi = ffi.new("PROCESS_INFORMATION")

  local creation_flags = bit.bor(CREATE_NO_WINDOW, DETACHED_PROCESS)

  print("Launching process with final command: " .. final_cmdline)

  -- The environment block parameter is now `nil` as it's handled by the command line.
  local ok = ffi.C.CreateProcessW(nil, utf8_to_utf16(final_cmdline), nil, nil, false, creation_flags, nil, nil, si, pi)

  if ok == 0 then
    print("CreateProcessW failed. Error code: ", ffi.C.GetLastError())
    return false
  end

  ffi.C.CloseHandle(pi.hProcess)
  ffi.C.CloseHandle(pi.hThread)
  return true
end

-- helper function to quote app paths
local function quote(str)
  return '"' .. str:gsub('"', '\\"') .. '"'
end

-- helper function to join paths correctly
local function path_join(...)
  local parts = { ... }
  local sep = package.config:sub(1, 1) -- '/' or '\'
  local path = table.concat(parts, sep)
  -- Tidy up the path by replacing multiple separators with a single one
  path = path:gsub(sep .. sep .. "+", sep)
  return path
end

local function get_script_dir()
  local source = debug.getinfo(1, "S").source
  if source:sub(1, 1) == "@" then
    local script_path = source:sub(2)
    local sep = package.config:sub(1, 1) -- '/' or '\'
    return script_path:match("(.*" .. sep .. ")") or "./"
  else
    -- source is something like =stdin or =...
    return "./"
  end
end

local script_dir = get_script_dir()

--- Reads the HushCut installation path from the Windows Registry.
-- @return string The installation path, or a dynamically determined fallback if not found.
local function GetWinInstallPath()
  if jit.os ~= "Windows" then
    return nil
  end

  -- Create a robust fallback path.
  local local_app_data = os.getenv("LOCALAPPDATA")
  local fallback_path = path_join(local_app_data, "HushCut")

  -- The registry key where the path is stored.
  local reg_key = "HKCU\\SOFTWARE\\oliwoli\\HushCut"
  local command = 'reg query "' .. reg_key .. '" /v InstallDirectory'

  local pipe = popen_hidden_windows(command)
  if not pipe then return fallback_path end

  local output_lines = {}
  for line in pipe:lines() do
    table.insert(output_lines, line)
  end
  pipe:close()
  local output = table.concat(output_lines, "\n")

  -- We use a string pattern to find the line with "InstallDirectory"
  -- and capture the path that follows "REG_SZ".
  local path = output:match("InstallDirectory%s+REG_SZ%s+(.*)")

  if path then
    -- If found, trim whitespace and return the path from the registry.
    return path:match("^%s*(.-)%s*$")
  end

  -- If the registry key wasn't found, return the fallback path.
  return fallback_path
end

local go_server_port = nil
local TEMP_DIR = path_join(script_dir, ".hushcut_res", "tmp")
local AUTH_TOKEN = ""

---
-- Sends a JSON message to the Go server via an HTTP POST request.
-- @param message_type (string) The type of the message being sent.
-- @param payload (table) The Lua table to be sent as the JSON payload.
-- @param task_id (string, optional) An identifier for the task.
-- @return (boolean) True on success, false on failure.
--
local function send_message_to_go(message_type, payload, task_id)
  if not go_server_port then
    print("Lua Error: Go server port not configured. Cannot send message to Go.")
    return false
  end


  local go_message = { Type = message_type, Payload = payload }

  -- Create a state table with a custom exception handler for the JSON encoder.
  -- This mimics the Python fallback_serializer by converting unknown types to a string.
  local state = {
    exception = function(reason, _value, _state, defaultmessage)
      if reason == 'unsupported type' then
        -- Fallback to string representation for any unsupported type (like userdata).
        -- We must quote the string to make it a valid JSON string value.
        return json.quotestring(tostring("<BMD_Object>"))
      end
      -- For any other error, re-raise it to halt execution.
      error(defaultmessage, 0)
    end
  }

  -- Encode the payload with the custom handler.
  -- Use pcall to safely handle any potential encoding errors.
  local success, json_payload = pcall(json.encode, go_message, state)

  if not success then
    print("Lua (to Go): JSON encoding failed: " .. tostring(json_payload))
    return false
  end


  local path = "/msg"
  if task_id then
    path = path .. "?task_id=" .. task_id
  end
  local url = "http://localhost:" .. go_server_port .. path

  local tmp_filename = TEMP_DIR .. "/payload.json"
  local f = io.open(tmp_filename, "w")
  if not f then
    print("Lua (to Go): Failed to open temp file for payload.")
    return false
  end
  f:write(json_payload)
  f:close()

  local command = string.format(
    'curl -s -X POST -H "Content-Type: application/json" --data-binary "@%s" "%s"' ..
    ' -w "\\n%%{http_code}" --header "Authorization: Bearer %s"',
    tmp_filename,
    url,
    AUTH_TOKEN
  )
  local handle = popen_hidden(command, jit.os)
  if not handle then
    print("Lua (to Go): Failed to execute curl command.")
    return false
  end

  local response_lines = {}
  for line in handle:lines() do
    table.insert(response_lines, line)
  end
  handle:close()

  if #response_lines == 0 then
    print("Lua (to Go): No response from curl command for message type '" .. message_type .. "'.")
    return false
  end

  local status_code_str = table.remove(response_lines)
  local response_body = table.concat(response_lines, "\n")
  local status_code = tonumber(status_code_str)

  if status_code and status_code >= 200 and status_code < 300 then
    -- Suppressing success messages for progress updates to avoid log spam
    if message_type ~= "taskUpdate" then
      print("Lua (to Go): Message type '" ..
        message_type .. "' sent successfully. Task id: " .. (task_id or 'nil') .. ". Go responded: " .. status_code)
    end
    return true
  else
    print("Lua (to Go): Error sending message type '" ..
      message_type .. "'. Go responded with status " .. (status_code_str or 'N/A') .. ": " .. response_body)
    return false
  end
end


local function send_result_with_alert(alertTitle, alertMessage, task_id, alertSeverity)
  if not go_server_port then
    print("Lua Error: Go server port not configured. Cannot send result with alert.")
    return false
  end


  -- Construct the message payload
  local payload = {
    status = "error",
    message = alertMessage,
    shouldShowAlert = true,
    alertTitle = alertTitle,
    alertMessage = alertMessage,
    alertSeverity = alertSeverity or "error",
  }

  print(alertTitle .. ": " .. alertMessage)
  -- Send the message to the Go server
  return send_message_to_go("taskResult", payload, task_id)
end

-- =============================================================================
-- Progress Tracker
-- =============================================================================
local ProgressTracker = {}
ProgressTracker.__index = ProgressTracker

function ProgressTracker:new()
  local instance = setmetatable({}, ProgressTracker)
  instance.task_id = ""
  instance._tasks = {}
  instance._total_weight = 0.0
  instance._task_progress = {}
  instance._last_report = 0
  return instance
end

function ProgressTracker:start_new_run(weighted_tasks, task_id)
  print("Initializing tracker for Task ID: " .. tostring(task_id))
  self.task_id = task_id
  local original_total = 0
  for _, weight in pairs(weighted_tasks) do
    original_total = original_total + weight
  end

  if original_total == 0 then
    self._tasks = {}
    self._total_weight = 0.0
  else
    local scaling_factor = 100 / original_total
    self._tasks = {}
    for name, weight in pairs(weighted_tasks) do
      self._tasks[name] = weight * scaling_factor
    end
    self._total_weight = 100.0
  end

  self._task_progress = {}
  for name, _ in pairs(self._tasks) do
    self._task_progress[name] = 0.0
  end
end

function ProgressTracker:get_percentage()
  if self._total_weight == 0 then
    return 0.0
  end
  local current_progress = 0
  for _, progress in pairs(self._task_progress) do
    current_progress = current_progress + progress
  end
  return (current_progress / self._total_weight) * 100
end

function ProgressTracker:_report_progress(message, important)
  important = important or false
  local percentage = self:get_percentage()
  if percentage >= 100.0 then
    important = true
  end

  local current_time = os.clock()
  if (current_time - self._last_report > 0.125) or important then
    local payload = {
      progress = percentage,
      message = message
    }
    send_message_to_go("taskUpdate", payload, self.task_id)
    self._last_report = current_time
  end
end

function ProgressTracker:update_task_progress(task_name, percentage, message)
  if not self.task_id or self.task_id == "" then
    print("Warning: Tracker not initialized. Call start_new_run() first.")
    return
  end
  if not self._tasks[task_name] then
    print("Warning: Task '" .. task_name .. "' not found.")
    return
  end

  percentage = math.max(0, math.min(100, percentage))
  local important = (percentage == 100.0)
  if message and not important then
    important = true
  end

  self._task_progress[task_name] = self._tasks[task_name] * (percentage / 100.0)
  local update_message = message or ""
  print(string.format("Updating '%s' to %.1f%%. Overall: %.2f%%", task_name, percentage, self:get_percentage()))
  self:_report_progress(update_message, important)
end

function ProgressTracker:complete_task(task_name)
  self:update_task_progress(task_name, 100.0, task_name .. " complete")
end

-- Global tracker instance
local TRACKER = ProgressTracker:new()
local TASKS = { prepare = 5, append = 45, verify = 10, link = 40 }
local os_type = jit.os
local potential_paths

local win_install_path = GetWinInstallPath()

if os_type == "OSX" then
  local home = os.getenv("HOME")
  if not home then
    -- This is very rare, but good to handle.
    return nil, "HOME environment variable not set."
  end

  -- Construct standard path for Caches.
  local cache_path = path_join(home, "Library", "Caches", "HushCut")
  os.execute("mkdir -p '" .. cache_path .. "'")
  TEMP_DIR = path_join(cache_path, "tmp")
  os.execute("mkdir -p '" .. TEMP_DIR .. "'")
  potential_paths = {
    path_join("/Applications", "HushCut.app", "Contents", "MacOS", "HushCut"),
    path_join(script_dir, "HushCut.app", "Contents", "MacOS", "HushCut"),
    path_join(script_dir, "..", "..", "build", "bin", "HushCut.app", "Contents", "MacOS", "HushCut"),
    path_join(script_dir, "..", "..", "build", "bin", "HushCut"),
  }
elseif os_type == "Windows" then
  local local_app_data = os.getenv("LOCALAPPDATA")
  if local_app_data and local_app_data ~= "" then
    TEMP_DIR = path_join(local_app_data, "HushCut", "tmp")
  else
    TEMP_DIR = path_join(win_install_path, "tmp")
  end
  make_dir(TEMP_DIR)
  potential_paths = {
    path_join(win_install_path, "HushCut.exe"),
    path_join(script_dir, "HushCut.exe"),
    path_join(script_dir, "..", "..", "build", "bin", "HushCut.exe"),
  }
else
  local cache_home = os.getenv("XDG_CACHE_HOME")
  if not cache_home or cache_home == "" then
    local home = os.getenv("HOME") or ""
    cache_home = path_join(home, ".cache")
  end
  TEMP_DIR = path_join(cache_home, "HushCut", "tmp")
  make_dir(TEMP_DIR)
  potential_paths = {
    path_join(script_dir, "HushCut"),
    path_join(script_dir, "..", "..", "build", "bin", "HushCut"),
  }
end


local go_app_path = nil
for _, path in ipairs(potential_paths) do
  local f = io.open(path, "r")
  if f then
    f:close()
    go_app_path = path
    break
  end
end

local lua_helper_path = go_app_path
if os_type == "Windows" then
  lua_helper_path = path_join(win_install_path, "davinci_lua_helper.exe")
end


local function find_free_port()
  local command = quote(go_app_path) .. " --lua-helper --find-port"
  local handle = popen_hidden(command, os_type)
  if handle then
    local output_lines = {}
    for line in handle:lines() do
      table.insert(output_lines, line)
    end
    handle:close()
    local port = table.concat(output_lines)
    if port then
      return port:gsub("%s+", "")
    end
  end
  return nil
end


local function get_resolve()
  if resolve then
    return resolve
  end
  local success, result = pcall(function()
    ---@diagnostic disable-next-line: undefined-global
    return Resolve()
  end)

  if success and result then
    return result
  else
    print("Warning: Failed to obtain Resolve object.")
    print("Details:", result)

    return resolve
  end
end

local free_port = find_free_port()


---@diagnostic disable-next-line: undefined-global
local resolve_obj = get_resolve()
if not resolve_obj then
  print("Lua Error: Resolve object not found. Ensure this script is run inside DaVinci Resolve.")
  return
end
local pm = nil
local project = nil
local media_pool = nil
local timeline = nil
local created_timelines = {}


if resolve_obj then
  pm = resolve_obj:GetProjectManager()
  if pm then
    project = pm:GetCurrentProject()
    if project then
      media_pool = project:GetMediaPool()
      timeline = project:GetCurrentTimeline()
    end
  end
end


local function make_dir(path)
  local is_windows = (os_type == "Windows")
  local command
  if is_windows then
    command = string.format('cmd /c mkdir "%s"', path)
    execute_hidden_with_env(command, nil)
  else
    command = 'mkdir -p "' .. path .. '"'
    -- os.execute is fine on macOS/Linux and does not cause popups.
    os.execute(command)
  end
  return true
end

if not make_dir(TEMP_DIR) then
  print("Error. Could not make temp directory")
  return
end

local make_new_timeline = true
local MAX_RETRIES = 100
local project_data = nil
local uuid_lookup = {}

-- UUID generator with optional deterministic seed
local function uuid()
  -- call the script with --uuid-from-str <path>
  local command = string.format("%s --lua-helper --uuid 1", quote(lua_helper_path))
  local handle = popen_hidden(command, os_type)
  if not handle then
    print("Lua Error: Failed to execute command to get UUID")
    return nil
  else
    local output_lines = {}
    for line in handle:lines() do
      table.insert(output_lines, line)
    end
    handle:close()
    local uuid_str = table.concat(output_lines)

    if uuid_str and #uuid_str > 0 then
      return uuid_str:gsub("%s+", "") -- Remove any whitespace
    else
      print("Lua Error: No UUID returned from command.")
      return nil
    end
  end
end

-- Placeholder for a function that creates a UUID from a file path.
local function uuid_from_path(path)
  -- call the script with --uuid-from-str <path>
  local command = string.format("%s --lua-helper --uuid-from-str '%s'", quote(lua_helper_path), path)
  local handle = popen_hidden(command, os_type)
  if not handle then
    print("Lua Error: Failed to execute command to get UUID from path: " .. path)
    return nil
  else
    local output_lines = {}
    for line in handle:lines() do
      table.insert(output_lines, line)
    end
    handle:close()

    local uuid_str = table.concat(output_lines)
    if uuid_str and #uuid_str > 0 then
      return uuid_str:gsub("%s+", "") -- Remove any whitespace
    else
      print("Lua Error: No UUID returned for path: " .. path)
      return nil
    end
  end
end


local function uuid_from_paths(paths)
  local json_input, err = json.encode(paths)
  if not json_input then
    error("Failed to encode JSON for uuid_from_paths: " .. tostring(err))
  end

  local tmp_path = path_join(TEMP_DIR, "uuid_input.json")
  local f, ferr = io.open(tmp_path, "w")
  if not f then
    error("Failed to open temp file for writing: " .. tostring(ferr))
  end
  f:write(json_input)
  f:close()

  local command
  if os_type == "Windows" then
    -- write JSON to temp file
    command = string.format("%s --lua-helper --input-file %s", quote(lua_helper_path), quote(tmp_path))
  else
    -- pipe via stdin
    command = string.format("echo %s | %s --lua-helper", quote(json_input), quote(lua_helper_path))
  end
  print("starting uid batch process with command: " .. command)
  local handle = popen_hidden(command, os_type)
  if not handle then
    print("Lua Error: Failed to execute command for UUID batch")
    return {}
  end

  local uuids = {}
  for line in handle:lines() do
    uuids[#uuids + 1] = line:gsub("%s+", "")
  end
  handle:close()
  return uuids
end




local function get_item_id(_bmd_item, item_name, start_frame, track_type, track_index)
  -- This creates an ID like: "MyClip-video-1--120"
  return string.format("%s-%s-%d--%d", item_name, track_type, track_index, start_frame)
end


-- luacheck: ignore PrintTable
local function PrintTable(t, indent)
  indent = indent or 0
  local formatting = string.rep("  ", indent)
  for k, v in pairs(t) do
    local key = tostring(k)
    if type(v) == "table" then
      print(formatting .. key .. " = {")
      PrintTable(v, indent + 1)
      print(formatting .. "}")
    else
      print(formatting .. key .. " = " .. tostring(v))
    end
  end
end

local function generate_uuid_from_nested_clips(top_level_item, nested_clips)
  -- 1. Start with the top-level clip's unique properties.
  local bmd_item = top_level_item.bmd_mpi
  local seed_string = bmd_item and ("bmd_id:" .. bmd_item:GetUniqueId() .. ";") or "bmd_id:<unknown>;"

  -- 2. Add properties from all nested clips.
  -- Sort by the clip's start time within the container.
  table.sort(nested_clips, function(a, b) return a.start_frame < b.start_frame end)

  local nested_strings = {}
  for _, clip in ipairs(nested_clips) do
    local clip_signature = string.format("path:%s,start:%s,end:%s,s_start:%s,s_end:%s",
      tostring(clip.source_file_path), tostring(clip.start_frame), tostring(clip.end_frame),
      tostring(clip.source_start_frame), tostring(clip.source_end_frame)
    )
    table.insert(nested_strings, clip_signature)
  end

  seed_string = seed_string .. "nested_clips[" .. table.concat(nested_strings, "||") .. "]"

  -- 3. Generate a deterministic UUID from the canonical seed string by calling Go helper.
  local command = string.format("%s --lua-helper --uuid-from-str '%s'", quote(lua_helper_path), seed_string)
  local handle = popen_hidden(command, os_type)
  if not handle then
    print("Lua Error: Failed to execute command to get UUID from string.")
    return uuid() -- fallback to random
  else
    local output_lines = {}
    for line in handle:lines() do
      table.insert(output_lines, line)
    end
    handle:close()
    local uuid_str = table.concat(output_lines)
    if uuid_str and #uuid_str > 0 then
      return uuid_str:gsub("%s+", "") -- Remove any whitespace
    else
      print("Lua Error: No UUID returned for seed string.")
      return uuid() -- fallback to random
    end
  end
end

---
-- Finds unique compound/multicam content and updates their properties.
-- @param audio_timeline_items (table) A list of all audio items from the timeline.
-- @param curr_processed_file_names (table) A list of filenames already processed.
--
local function mixdown_compound_clips(audio_timeline_items, curr_processed_file_names)
  -- --- Pass 1: Map all compound/multicam clips by their content UUID ---
  local content_map = {}
  for _, item in ipairs(audio_timeline_items) do
    if item.type and item.nested_clips and #item.nested_clips > 0 then
      local content_uuid = generate_uuid_from_nested_clips(item, item.nested_clips)
      if not content_map[content_uuid] then
        content_map[content_uuid] = {}
      end
      table.insert(content_map[content_uuid], item)
    end
  end

  -- --- Pass 2: Process each unique content group ---
  for content_uuid, items_in_group in pairs(content_map) do
    local representative_item = items_in_group[1]
    local output_filename = content_uuid .. ".wav"
    local output_wav_path = path_join(TEMP_DIR, output_filename)

    local needs_render = true
    for _, name in ipairs(curr_processed_file_names) do
      if name == output_filename then
        needs_render = false
        break
      end
    end

    if needs_render then
      print("Go Mode: Skipping local render for new content ID " .. content_uuid .. ". Go will handle it.")
    else
      print("Content for '" .. representative_item.name .. "' is unchanged. Skipping render.")
    end

    for _, tl_item in ipairs(items_in_group) do
      tl_item.processed_file_name = output_filename
      tl_item.source_file_path = output_wav_path
    end
  end
end

local function safe_get(tbl, ...)
  local current = tbl
  for i = 1, select('#', ...) do
    local key = select(i, ...)
    if type(current) ~= 'table' or current[key] == nil then
      return nil
    end
    current = current[key]
  end
  return current
end

-- =============================================================================
-- DATA GATHERING & PROCESSING
-- =============================================================================

---
-- Gathers all items of a specific type (video or audio) from the timeline.
-- @param track_type (string) The type of track to scan ("video" or "audio").
-- @param timeline (bmd.Timeline) The current timeline object.
-- @return (table) A list of timeline item tables.
--
local function file_exists_readable(path)
  if not path or path == "" then
    return false
  end
  local f = io.open(path, "rb")
  if f then
    f:close()
    return true
  end
  return false
end

local function resolve_media_file_path(media_pool_item)
  if not media_pool_item then
    return ""
  end

  local file_path = media_pool_item:GetClipProperty("File Path") or ""
  if file_path ~= "" and file_exists_readable(file_path) then
    return file_path
  end

  local proxy_path = media_pool_item:GetClipProperty("Proxy Media Path") or ""
  if proxy_path ~= "" and file_exists_readable(proxy_path) then
    print("Original media offline (" .. file_path .. "), falling back to proxy media: " .. proxy_path)
    return proxy_path
  end

  return file_path
end

local function get_items_by_tracktype(track_type, bmd_timeline, timeline_fps)
  if not timeline_fps and bmd_timeline then
    local tl_fps_setting = bmd_timeline:GetSetting("timelineFrameRate")
    timeline_fps = tonumber(tl_fps_setting)
  end
  timeline_fps = timeline_fps or 30.0

  local items = {}
  local track_count = bmd_timeline:GetTrackCount(track_type)

  -- Collect unseen paths
  local unseen_paths = {}

  for i = 1, track_count do
    local track_items = bmd_timeline:GetItemListInTrack(track_type, i)
    if track_items then
      for _, item_bmd in ipairs(track_items) do
        local media_pool_item = item_bmd:GetMediaPoolItem()
        local source_file_path = resolve_media_file_path(media_pool_item)

        if source_file_path ~= "" and not uuid_lookup[source_file_path] then
          table.insert(unseen_paths, source_file_path)
        end
      end
    end
  end

  -- Resolve UUIDs in one batch
  if #unseen_paths > 0 then
    local new_uuids = uuid_from_paths(unseen_paths)
    for i, path in ipairs(unseen_paths) do
      uuid_lookup[path] = new_uuids[i]
    end
  end

  for i = 1, track_count do
    local track_items = bmd_timeline:GetItemListInTrack(track_type, i)
    if track_items then
      for _, item_bmd in ipairs(track_items) do
        local start_val = item_bmd:GetStart(true)
        local start_frame = tonumber(start_val) or 0.0

        local item_name = item_bmd:GetName()
        local media_pool_item = item_bmd:GetMediaPoolItem()

        local left_val = item_bmd:GetLeftOffset(true)
        local left_offset = left_val and tonumber(left_val) or 0.0

        local duration_val = item_bmd:GetDuration(true)
        local duration = duration_val and tonumber(duration_val) or 0.0

        local source_start_float = left_offset
        local source_end_float = (left_offset ~= 0.0) and (left_offset + duration) or duration

        local source_file_path = resolve_media_file_path(media_pool_item)
        local processed_file_name = nil
        local source_uuid = (source_file_path ~= "") and uuid_lookup[source_file_path] or ""
        if source_file_path and source_file_path ~= "" then
          processed_file_name = source_uuid .. ".wav"
        end

        local source_fps = timeline_fps
        if media_pool_item then
          local clip_fps_str = media_pool_item:GetClipProperty("FPS")
          local clip_fps_num = tonumber(clip_fps_str)
          if clip_fps_num and clip_fps_num > 0 then
            source_fps = clip_fps_num
          end
        end


        local timeline_item = {
          bmd_item = item_bmd,
          bmd_mpi = media_pool_item,
          duration = duration, -- duration is used in find_closest_match
          name = item_name,
          edit_instructions = {},
          start_frame = start_frame,
          end_frame = item_bmd:GetEnd(true),
          id = get_item_id(item_bmd, item_name, start_frame, track_type, i),
          track_type = track_type,
          track_index = i,
          source_fps = source_fps,
          source_file_path = source_file_path,
          processed_file_name = processed_file_name,
          source_uuid = source_uuid,
          source_start_frame = source_start_float,
          source_end_frame = source_end_float,
          source_channel = {
            stream_idx = 1,
            channel_idx = 0,
          },
          link_group_id = nil,
          type = nil,
          nested_clips = nil,
        }

        if media_pool_item and source_file_path == "" then
          local clip_type = media_pool_item:GetClipProperty("Type")
          print("Detected complex clip type: " .. tostring(clip_type) .. " for item: " .. item_name)
          timeline_item.type = clip_type
          timeline_item.nested_clips = {}
        end

        table.insert(items, timeline_item)
      end
    end
  end
  return items
end

-- Placeholder function, needs implementation.
local function export_timeline_to_otio(davinci_tl, file_path)
  if not resolve_obj then return end
  if not davinci_tl then
    print("No timeline to export.")
    return
  end
  -- In a real implementation, this would use Resolve's API to export the timeline.
  local success = davinci_tl:Export(file_path, resolve_obj.EXPORT_OTIO)
  if success then
    print("Timeline exported successfully to " .. file_path)
  else
    print("Failed to export timeline.")
  end
end


local function _create_nested_audio_item_from_otio(otio_clip, clip_start_in_container, timeline_fps, _max_duration)
  local media_refs = otio_clip.media_references
  if not media_refs then return nil end

  local active_media_key = otio_clip.active_media_reference_key or "DEFAULT_MEDIA"
  local media_ref = media_refs[active_media_key]

  local is_ext = media_ref and media_ref.OTIO_SCHEMA and
      string.lower(media_ref.OTIO_SCHEMA):find("externalreference", 1, true) ~= nil
  if not is_ext then
    return nil
  end

  local source_path_uri = media_ref.target_url
  if not source_path_uri then return nil end

  local source_file_path
  if source_path_uri:sub(1, 7) == "file://" then
    source_file_path = source_path_uri:sub(8)
  else
    source_file_path = source_path_uri
  end

  local source_uuid = uuid_from_path(source_file_path)

  local source_range = otio_clip.source_range
  local available_range = media_ref.available_range
  if not source_range or not available_range then return nil end

  local clip_start_rt = source_range.start_time or {}
  local clip_duration_rt = source_range.duration or {}
  local media_start_rt = available_range.start_time or {}

  local clip_start_val = clip_start_rt.value or 0.0
  local clip_start_rate = clip_start_rt.rate or timeline_fps
  local duration_val = clip_duration_rt.value or 0.0
  local duration_rate = clip_duration_rt.rate or timeline_fps
  local media_start_val = media_start_rt.value or 0.0
  local media_start_rate = media_start_rt.rate or timeline_fps

  local clip_start_sec = clip_start_val / clip_start_rate
  local media_start_sec = media_start_val / media_start_rate
  local duration_sec = duration_val / duration_rate

  local normalized_start_sec = clip_start_sec - media_start_sec
  local normalized_source_start_frame = normalized_start_sec * timeline_fps
  local duration_frames = duration_sec * timeline_fps

  local source_channel = {
    stream_idx = 1,
    channel_idx = 0,
  }
  local processed_file_name = source_uuid .. ".wav"

  local resolve_meta = safe_get(otio_clip, "metadata", "Resolve_OTIO") or {}
  local mapping_str = resolve_meta.AudioMapping

  if mapping_str and mapping_str ~= "" then
    local ok, mapping = pcall(json.decode, mapping_str)
    if ok and mapping and mapping.track_mapping then
      local first_key = next(mapping.track_mapping)

      if first_key then
        local clip_track_map = mapping.track_mapping[first_key] or {}
        local clip_type = clip_track_map.type
        local channel_indices = clip_track_map.channel_idx or {}

        if clip_type and #channel_indices > 0 then
          local resolve_channel = channel_indices[1] or 1
          local ffmpeg_ch = resolve_channel - 1 -- 1-based → 0-based
          local stream_idx = 0

          source_channel = {
            stream_idx = stream_idx,
            channel_idx = ffmpeg_ch,
          }
          processed_file_name = source_uuid .. "_ch" .. tostring(ffmpeg_ch) .. ".wav"
        end
      end
    else
      print("Warning: Could not decode audio mapping for '" ..
        tostring(otio_clip.name) ..
        "'. Defaulting to mono mixdown.")
    end
  end

  local nested_item = {
    source_file_path = source_file_path,
    processed_file_name = processed_file_name,
    source_channel = source_channel,
    start_frame = clip_start_in_container,
    end_frame = clip_start_in_container + duration_frames,
    source_start_frame = normalized_source_start_frame,
    source_end_frame = normalized_source_start_frame + duration_frames,
    duration = duration_frames,
    edit_instructions = {},
    nested_items = nil,
  }
  return nested_item
end

local _recursive_otio_parser -- Forward declaration
_recursive_otio_parser = function(otio_composable, timeline_fps, active_angle_name, container_duration)
  local found_clips = {}

  for _, track in ipairs(otio_composable.children or {}) do
    if string.lower(track.kind or "") == "audio" then
      if not active_angle_name or track.name == active_angle_name then
        local playhead = 0.0
        for _, item_in_track in ipairs(track.children or {}) do
          if container_duration and playhead >= container_duration then break end

          local schema = string.lower(item_in_track.OTIO_SCHEMA or "")
          local item_duration = safe_get(item_in_track, "source_range", "duration", "value") or 0.0
          local effective_duration = item_duration

          if container_duration then
            local remaining_time = container_duration - playhead
            if item_duration > remaining_time then
              effective_duration = math.max(0, remaining_time)
            end
          end

          if schema:find("gap", 1, true) then
            playhead = playhead + item_duration
          else
            if effective_duration > 0 then
              if schema:find("clip", 1, true) then
                local item = _create_nested_audio_item_from_otio(item_in_track, playhead, timeline_fps,
                  effective_duration)
                if item then table.insert(found_clips, item) end
              elseif schema:find("stack", 1, true) then
                local nested_clips = _recursive_otio_parser(item_in_track, timeline_fps, active_angle_name,
                  container_duration)
                for _, nested_clip in ipairs(nested_clips) do
                  nested_clip.start_frame = nested_clip.start_frame + playhead
                  nested_clip.end_frame = nested_clip.end_frame + playhead
                  table.insert(found_clips, nested_clip)
                end
              end
            end
            playhead = playhead + item_duration
          end
        end
      end
    end
  end
  return found_clips
end

local function populate_nested_clips(input_otio_path)
  if not project_data or not project_data.timeline then
    print("Cannot populate nested clips: project_data is not configured.")
    return
  end

  local f = io.open(input_otio_path, "r")
  if not f then
    print("Failed to read OTIO file: " .. input_otio_path)
    return
  end
  local otio_json_str = f:read("*a")
  f:close()

  local ok, otio_data = pcall(json.decode, otio_json_str)
  if not ok then
    print("Failed to parse OTIO JSON: " .. tostring(otio_data))
    return
  end

  local pd_timeline = project_data.timeline
  local all_pd_items = {}
  for _, item in ipairs(pd_timeline.video_track_items or {}) do table.insert(all_pd_items, item) end
  for _, item in ipairs(pd_timeline.audio_track_items or {}) do table.insert(all_pd_items, item) end

  local timeline_start_frame = safe_get(otio_data, "global_start_time", "value") or 0.0
  local FRAME_MATCH_TOLERANCE = 0.5
  local audio_track_counter = 0

  for _, track in ipairs(safe_get(otio_data, "tracks", "children") or {}) do
    if string.lower(track.kind or "") == "audio" then
      audio_track_counter = audio_track_counter + 1
      local current_track_index = audio_track_counter
      local playhead_frames = 0

      for _, item in ipairs(track.children or {}) do
        local duration_val = safe_get(item, "source_range", "duration", "value") or 0.0
        local item_schema = string.lower(item.OTIO_SCHEMA or "")

        if item_schema:find("gap", 1, true) then
          playhead_frames = playhead_frames + duration_val
        elseif item_schema:find("stack", 1, true) then
          local container_duration = duration_val
          local resolve_meta = safe_get(item, "metadata", "Resolve_OTIO") or {}
          local sequence_type = resolve_meta["Sequence Type"]
          local active_angle_name = nil

          if sequence_type == "Multicam Clip" then
            local item_name = item.name or ""
            active_angle_name = string.match(item_name, "Angle %d+")
            if active_angle_name then
              print("Detected Multicam clip. Active audio angle: '" .. active_angle_name .. "'")
            else
              print("Could not parse active angle from Multicam name: '" .. item_name .. "'.")
            end
          end

          local nested_clips_for_this_instance = _recursive_otio_parser(item, pd_timeline.fps, active_angle_name,
            container_duration)

          if #nested_clips_for_this_instance > 0 then
            local record_frame_float = playhead_frames + timeline_start_frame
            local otio_item_name = item.name

            local corresponding_pd_item = nil
            local match_index = -1

            -- Iterate backwards to safely remove items
            for i = #all_pd_items, 1, -1 do
              local pd_item = all_pd_items[i]
              if pd_item.type and pd_item.track_index == current_track_index and
                  math.abs((pd_item.start_frame or -1) - record_frame_float) < FRAME_MATCH_TOLERANCE and
                  pd_item.name == otio_item_name then
                corresponding_pd_item = pd_item
                match_index = i
                break -- Found a match, stop searching
              end
            end

            if corresponding_pd_item then
              print(string.format("Assigning %d nested clips to project item '%s'", #nested_clips_for_this_instance,
                corresponding_pd_item.id))
              corresponding_pd_item.nested_clips = nested_clips_for_this_instance
              -- Consume the matched item
              table.remove(all_pd_items, match_index)
            else
              print("Could not find corresponding project item for OTIO stack '" ..
                tostring(otio_item_name) .. "' on track " .. tostring(current_track_index))
            end
          end
          playhead_frames = playhead_frames + duration_val
        else
          playhead_frames = playhead_frames + duration_val
        end
      end
    end
  end
end


---
-- Gathers and processes all required data from the current project and timeline.
-- @param project (bmd.Project) The current project object.
-- @param timeline (bmd.Timeline) The current timeline object.
-- @return (boolean, string|nil) A tuple of success status and an optional error message.
--
local function get_project_data(bmd_project, bmd_timeline)
  -- --- 1. Initial Data Gathering ---
  local timeline_fps_setting = bmd_timeline:GetSetting("timelineFrameRate")
  local timeline_fps = tonumber(timeline_fps_setting) or 30.0
  local audio_track_items = get_items_by_tracktype("audio", bmd_timeline, timeline_fps)
  local video_track_items = get_items_by_tracktype("video", bmd_timeline, timeline_fps)


  local files_table = {}
  setmetatable(files_table, { __jsontype = 'object' })

  project_data = {
    project_name = bmd_project:GetName(),
    timeline = {
      name = bmd_timeline:GetName(),
      fps = bmd_timeline:GetSetting("timelineFrameRate"),
      project_fps = bmd_project:GetSetting("timelineFrameRate"),
      start_timecode = bmd_timeline:GetStartTimecode(),
      curr_timecode = bmd_timeline:GetCurrentTimecode(),
      video_track_items = video_track_items,
      audio_track_items = audio_track_items,
    },
    files = files_table,
  }

  local has_complex_clips = false
  for _, item in ipairs(audio_track_items) do
    if item.type then
      has_complex_clips = true
      break
    end
  end

  if has_complex_clips then
    print("Complex clips found. Analyzing timeline structure with OTIO...")
    local input_otio_path = path_join(TEMP_DIR, "temp-timeline.otio")
    export_timeline_to_otio(bmd_timeline, input_otio_path)
    populate_nested_clips(input_otio_path) -- This should populate project_data
  end


  -- --- 2. Analyze Mappings & Define Streams ---
  print("Analyzing timeline items and audio channel mappings...")
  for _, item in ipairs(audio_track_items) do
    -- skip if no source_file_path
    if not item.source_file_path or item.source_file_path == "" then
      goto continue
    end

    local source_uuid = uuid_from_path(item.source_file_path) -- you’ll need to wrap your UUID logic here
    item.source_channel = {
      stream_idx = 1,
      channel_idx = 0,
    }
    item.processed_file_name = source_uuid .. ".wav"

    local success, mapping_str = pcall(function()
      return item.bmd_item:GetSourceAudioChannelMapping()
    end)

    if success and mapping_str and mapping_str ~= "" then
      item.source_audio_mapping = mapping_str
      local ok, mapping = pcall(json.decode, mapping_str)
      if ok and mapping and mapping.track_mapping then
        -- get first key in mapping.track_mapping
        local first_key = next(mapping.track_mapping)

        if first_key then
          local clip_track_map = mapping.track_mapping[first_key] or {}
          local clip_type = clip_track_map.type
          local channel_indices = clip_track_map.channel_idx or {}

          if clip_type and #channel_indices > 0 then
            local resolve_channel = channel_indices[1]
            local ffmpeg_ch = resolve_channel - 1 -- 1-based → 0-based
            local stream_idx = 0                  -- only one stream exists

            item.source_channel = {
              stream_idx = stream_idx,
              channel_idx = ffmpeg_ch,
            }
            item.processed_file_name = source_uuid .. "_ch" .. ffmpeg_ch .. ".wav"
          end
        end
      end
    else
      print("Warning: Could not get audio mapping for '" ..
        tostring(item.name) ..
        "'. Defaulting to mono mixdown. Error: " .. tostring(mapping_str))
    end

    ::continue::
  end

  -- --- 3. Populate the 'files' map ---
  for _, item in ipairs(audio_track_items) do
    local source_path = item.source_file_path
    if source_path and source_path ~= "" then
      if not project_data.files[source_path] then
        project_data.files[source_path] = {
          properties = { FPS = project_data.timeline.fps },
          processed_audio_path = "",
          timelineItems = {},
          fileSource = {
            file_path = source_path,
            uuid = uuid_lookup[item.source_file_path],
            bmd_media_pool_item = item.bmd_mpi,
          },
          silenceDetections = json.null,
        }
      end
    end
  end

  -- --- 4. Handle Compound Clips ---
  if has_complex_clips then
    print("Processing complex clips...")
    mixdown_compound_clips(audio_track_items, {})
  end

  return true, nil
end

-- =============================================================================
-- EDIT UNIFICATION LOGIC (from Python)
-- =============================================================================


local function _round_half_up(val)
  val = val or 0
  if val >= 0 then return math.floor(val + 0.5) end
  return -math.floor(-val + 0.5)
end

local function _source_frames_for_tl_dur(tl_dur, source_fps, timeline_fps)
  if tl_dur <= 0 then return 0 end
  if not timeline_fps or timeline_fps <= 1e-9 or not source_fps or source_fps <= 1e-9 then
    return math.max(1, tl_dur)
  end
  return math.max(1, math.ceil(tl_dur * (source_fps / timeline_fps) - 1e-9))
end

local function _deliverable_tl_dur(src_dur, source_fps, timeline_fps)
  if src_dur <= 0 then return 0 end
  if not timeline_fps or timeline_fps <= 1e-9 or not source_fps or source_fps <= 1e-9 then
    return math.max(1, src_dur)
  end
  return math.max(1, math.floor(src_dur * (timeline_fps / source_fps) + 1e-9))
end

local function _make_native_uncut_instruction(item, timeline_fps)
  local src_fps = item.source_fps or timeline_fps
  if src_fps < 1e-9 then src_fps = timeline_fps end
  local tl_start = _round_half_up(item.start_frame or 0)
  local tl_end = _round_half_up(item.end_frame or 0)
  local tl_dur = math.max(0, tl_end - tl_start)
  local src_to_tl = (timeline_fps > 1e-9) and (src_fps / timeline_fps) or 1.0
  local src_start = _round_half_up((item.source_start_frame or 0) * src_to_tl)
  local raw_src_end = _round_half_up((item.source_end_frame or 0) * src_to_tl)
  local min_src = _source_frames_for_tl_dur(tl_dur, src_fps, timeline_fps)
  local src_end = raw_src_end
  if (src_end - src_start) < min_src or _deliverable_tl_dur(src_end - src_start, src_fps, timeline_fps) > tl_dur then
    src_end = src_start + min_src
  end
  return {
    source_start_frame = src_start,
    source_end_frame = src_end,
    start_frame = tl_start,
    end_frame = tl_end,
    enabled = true,
  }
end

---
-- Deterministically matches an OTIO clip/stack to unconsumed ProjectData items
-- on `track_index` using exact integer timeline start frame.
--
local function find_exact_otio_matches(pd_items, record_frame, duration_val, track_index, consumed_indices)
  local target_start = _round_half_up(record_frame)
  local exact_matches = {}
  local best_idx = nil
  local best_dur_diff = math.huge

  for idx, item in ipairs(pd_items) do
    if not consumed_indices[idx] and item.track_index == track_index then
      if _round_half_up(item.start_frame or -1) == target_start then
        local dur_diff = math.abs((item.duration or -1) - duration_val)
        if dur_diff < 0.5 then
          table.insert(exact_matches, { idx = idx, item = item })
        elseif dur_diff < best_dur_diff then
          best_dur_diff = dur_diff
          best_idx = idx
        end
      end
    end
  end

  if #exact_matches > 0 then
    local res = {}
    for _, entry in ipairs(exact_matches) do
      consumed_indices[entry.idx] = true
      table.insert(res, entry.item)
    end
    return res
  end
  if best_idx ~= nil then
    consumed_indices[best_idx] = true
    return { pd_items[best_idx] }
  end
  return {}
end

---
-- First pass: Iterates through an OTIO track's children to deterministically match
-- corresponding items in the project data and assign `link_group_id`.
--
local function process_track_items(items, pd_timeline, pd_timeline_key,
                                   timeline_start_rate, timeline_start_frame,
                                   max_id, track_index)
  local timeline_fps = pd_timeline.fps or timeline_start_rate or 30.0
  local start_scale = (timeline_start_rate and timeline_start_rate > 0) and (timeline_fps / timeline_start_rate) or 1.0
  local tl_start_in_tl_fps = (timeline_start_frame or 0.0) * start_scale
  local playhead_frames = 0.0
  local consumed_indices = {}

  for _, item in ipairs(items) do
    if item then
      local item_schema = string.lower(item.OTIO_SCHEMA or "")
      local duration_val = 0
      if item.source_range and item.source_range.duration and item.source_range.duration.value then
        duration_val = item.source_range.duration.value
        local dur_rate = item.source_range.duration.rate
        if dur_rate and dur_rate > 0 and timeline_fps > 0 then
          duration_val = duration_val * (timeline_fps / dur_rate)
        end
      end

      if string.find(item_schema, "gap") then
        playhead_frames = playhead_frames + duration_val
      elseif string.find(item_schema, "clip") or string.find(item_schema, "stack") then
        local record_frame_float = playhead_frames + tl_start_in_tl_fps
        local pd_items = pd_timeline[pd_timeline_key] or {}

        local corresponding_items = find_exact_otio_matches(
          pd_items,
          record_frame_float,
          duration_val,
          track_index,
          consumed_indices
        )

        if #corresponding_items == 0 then
          print("Warning: Could not find a corresponding project item for OTIO item at frame " ..
            tostring(record_frame_float) .. " on track " .. tostring(track_index))
        else
          local link_group_id = nil
          local audio_mapping = nil
          if item.metadata and item.metadata.Resolve_OTIO then
            link_group_id = item.metadata.Resolve_OTIO["Link Group ID"]
            audio_mapping = item.metadata.Resolve_OTIO["AudioMapping"]
          end
          print("Processing item '" .. tostring(item.name) .. "' on track " .. tostring(track_index) ..
            " with link group ID: " .. tostring(link_group_id))

          if link_group_id ~= nil then
            for _, corresponding_item in ipairs(corresponding_items) do
              corresponding_item.link_group_id = link_group_id
            end
            max_id = math.max(max_id, link_group_id)
          end

          if audio_mapping and audio_mapping ~= "" then
            for _, corresponding_item in ipairs(corresponding_items) do
              if not corresponding_item.source_audio_mapping then
                corresponding_item.source_audio_mapping = audio_mapping
              end
            end
          end
        end
        playhead_frames = playhead_frames + duration_val
      end
    end
  end
  return max_id
end


local function _unify_timeline_domain_intervals(items, timeline_fps)
  local EPSILON = 1e-9
  local events = {}
  for _, item in ipairs(items) do
    if item.edit_instructions and #item.edit_instructions > 0 then
      local src_fps = item.source_fps or timeline_fps
      if src_fps < EPSILON then src_fps = timeline_fps end
      local orig_tl_start = item.start_frame or 0.0
      local orig_src_native = (item.source_start_frame or 0.0) * (src_fps / timeline_fps)
      local src_to_tl = timeline_fps / src_fps

      for _, edit in ipairs(item.edit_instructions) do
        if edit.source_start_frame ~= nil and edit.source_end_frame ~= nil then
          local tl_s = orig_tl_start + (edit.source_start_frame - orig_src_native) * src_to_tl
          local tl_e = orig_tl_start + (edit.source_end_frame - orig_src_native) * src_to_tl
          local is_enabled = edit.enabled == nil or edit.enabled == true
          table.insert(events, { frame = tl_s, type = 1, enabled = is_enabled })
          table.insert(events, { frame = tl_e, type = -1, enabled = is_enabled })
        end
      end
    end
  end

  if #events == 0 then return {} end

  table.sort(events, function(a, b)
    if a.frame == b.frame then return a.type > b.type end
    return a.frame < b.frame
  end)

  local merged_segments = {}
  local active_enabled_count = 0
  local active_disabled_count = 0
  local last_frame = events[1].frame

  for _, event in ipairs(events) do
    if event.frame - last_frame > EPSILON then
      local is_segment_enabled = active_enabled_count > 0
      local is_segment_active = active_enabled_count > 0 or active_disabled_count > 0
      if is_segment_active then
        table.insert(merged_segments, {
          start_frame = last_frame,
          end_frame = event.frame,
          enabled = is_segment_enabled,
        })
      end
    end
    if event.type == 1 then
      if event.enabled then active_enabled_count = active_enabled_count + 1
      else active_disabled_count = active_disabled_count + 1 end
    else
      if event.enabled then active_enabled_count = active_enabled_count - 1
      else active_disabled_count = active_disabled_count - 1 end
    end
    last_frame = event.frame
  end

  if #merged_segments == 0 then return {} end

  local final_edits = {}
  local current_start = merged_segments[1].start_frame
  local current_end = merged_segments[1].end_frame
  local current_enabled = merged_segments[1].enabled
  for i = 2, #merged_segments do
    local seg = merged_segments[i]
    if math.abs(seg.start_frame - current_end) < EPSILON and seg.enabled == current_enabled then
      current_end = seg.end_frame
    else
      table.insert(final_edits, { current_start, current_end, current_enabled })
      current_start, current_end, current_enabled = seg.start_frame, seg.end_frame, seg.enabled
    end
  end
  table.insert(final_edits, { current_start, current_end, current_enabled })

  local filtered = {}
  for _, edit in ipairs(final_edits) do
    if (edit[2] - edit[1]) >= (1.0 - 1e-6) then
      table.insert(filtered, edit)
    end
  end
  return filtered
end


local function clip_is_uncut(item, timeline_fps)
  if not item.edit_instructions or #item.edit_instructions == 0 then
    return true
  end
  if #item.edit_instructions > 1 then
    return false
  end

  local edit = item.edit_instructions[1]
  if edit.enabled == false then
    return false
  end

  local tl_fps = timeline_fps
  if not tl_fps or tl_fps < 1e-9 then
    tl_fps = (project_data and project_data.timeline and project_data.timeline.fps) or item.source_fps or 30.0
  end
  local src_fps = item.source_fps or tl_fps
  if src_fps < 1e-9 then src_fps = tl_fps end

  local tl_start = _round_half_up(item.start_frame or 0)
  local tl_end = _round_half_up(item.end_frame or 0)
  local tl_dur = math.max(0, tl_end - tl_start)
  local src_to_tl = src_fps / tl_fps
  local expected_src_start = _round_half_up((item.source_start_frame or 0) * src_to_tl)
  local expected_src_end = _round_half_up((item.source_end_frame or 0) * src_to_tl)
  local min_src = _source_frames_for_tl_dur(tl_dur, src_fps, tl_fps)
  local expected_src_end_max = math.max(expected_src_end, expected_src_start + min_src)

  local e_tl_start = _round_half_up(edit.start_frame or 0)
  local e_tl_end = _round_half_up(edit.end_frame or 0)
  local e_src_start = edit.source_start_frame or 0
  local e_src_end = edit.source_end_frame or 0

  if e_tl_start == tl_start and e_tl_end == tl_end and math.abs(e_src_start - expected_src_start) <= 1.0 then
    if math.abs(e_src_end - expected_src_end) <= 1.0 or math.abs(e_src_end - expected_src_end_max) <= 1.0 then
      return true
    end
  end

  return false
end

local function are_edits_equivalent(item1, item2)
  local edits1 = item1.edit_instructions or {}
  local edits2 = item2.edit_instructions or {}
  if #edits1 ~= #edits2 then return false end
  for i = 1, #edits1 do
    local e1 = edits1[i]
    local e2 = edits2[i]
    if _round_half_up(e1.start_frame or 0) ~= _round_half_up(e2.start_frame or 0) or
       _round_half_up(e1.end_frame or 0) ~= _round_half_up(e2.end_frame or 0) or
       (e1.enabled == false) ~= (e2.enabled == false) then
      return false
    end
  end
  return true
end

---
-- Reads an OTIO file to find linked clips, unifies their edit instructions
-- with exact integer timeline/source boundaries, and preserves uncut linked groups.
-- @param input_otio_path (string) Path to the OTIO JSON file.
--
local function unify_linked_items_in_project_data(input_otio_path)
  if not project_data or not project_data.timeline then
    print("Error: Could not initialize or find project data.")
    return
  end

  local pd_timeline = project_data.timeline
  local timeline_fps = pd_timeline.fps
  local project_fps = pd_timeline.project_fps
  local EPSILON = 1e-9

  if not timeline_fps or not project_fps or project_fps < EPSILON then
    print("Warning: Timeline or Project FPS not found or invalid. Cannot unify.")
    return
  end
  print("Info: Using Timeline FPS: " .. tostring(timeline_fps) .. ", Project FPS: " .. tostring(project_fps))

  local f = io.open(input_otio_path, "r")
  if not f then
    print("Error: Failed to read OTIO file at " .. input_otio_path)
    return
  end
  local otio_json_str = f:read("*a")
  f:close()
  local ok, otio_data = pcall(json.decode, otio_json_str)
  if not ok then
    print("Error: Failed to parse OTIO file: " .. tostring(otio_data))
    return
  end

  -- First Pass: Populate link_group_id from OTIO
  local max_link_group_id = 0
  local track_type_counters = { video = 0, audio = 0, subtitle = 0 }
  local timeline_rate = (otio_data.global_start_time and otio_data.global_start_time.rate) or 24
  local start_time_value = (otio_data.global_start_time and otio_data.global_start_time.value) or 0.0
  local timeline_start_frame = tonumber(start_time_value)

  if otio_data.tracks and otio_data.tracks.children then
    for _, track in ipairs(otio_data.tracks.children) do
      local kind = string.lower(track.kind or "")
      if track_type_counters[kind] then
        track_type_counters[kind] = track_type_counters[kind] + 1
        local current_track_index = track_type_counters[kind]
        local pd_key = kind .. "_track_items"
        max_link_group_id = math.max(max_link_group_id, process_track_items(
          track.children or {}, pd_timeline, pd_key, timeline_rate, timeline_start_frame, max_link_group_id,
          current_track_index
        ))
      end
    end
  end

  -- Collect all items and group them by link_group_id
  local all_pd_items = {}
  for _, item in ipairs(pd_timeline.video_track_items or {}) do table.insert(all_pd_items, item) end
  for _, item in ipairs(pd_timeline.audio_track_items or {}) do table.insert(all_pd_items, item) end
  local items_by_link_group = {}
  for _, item in ipairs(all_pd_items) do
    if item.link_group_id then
      if not items_by_link_group[item.link_group_id] then items_by_link_group[item.link_group_id] = {} end
      table.insert(items_by_link_group[item.link_group_id], item)
    end
  end

  -- Note: Unlinked items (link_group_id is nil) are left untouched here.

  for link_id, group_items in pairs(items_by_link_group) do
    if #group_items > 1 then
      local edited_items = {}
      for _, item in ipairs(group_items) do
        if item.edit_instructions and #item.edit_instructions > 0 and not clip_is_uncut(item, timeline_fps) then
          table.insert(edited_items, item)
        end
      end

      if #edited_items == 0 then
        local has_any_inst = false
        for _, item in ipairs(group_items) do
          if item.edit_instructions and #item.edit_instructions > 0 then
            has_any_inst = true
            break
          end
        end
        if has_any_inst then
          for _, item in ipairs(group_items) do
            if not item.edit_instructions or #item.edit_instructions == 0 or clip_is_uncut(item, timeline_fps) then
              item.edit_instructions = { _make_native_uncut_instruction(item, timeline_fps) }
            end
          end
          print("Info: Group " .. tostring(link_id) ..
            ": Normalized uncut linked group across " .. tostring(#group_items) .. " items.")
        end
      else
        local is_keep_silence = false
        for _, it in ipairs(edited_items) do
          for _, inst in ipairs(it.edit_instructions or {}) do
            if inst.enabled == false then
              is_keep_silence = true
              break
            end
          end
          if is_keep_silence then break end
        end

        local all_identical = true
        if #edited_items > 1 then
          for idx = 2, #edited_items do
            if not are_edits_equivalent(edited_items[1], edited_items[idx]) then
              all_identical = false
              break
            end
          end
        end

        -- Case 1: Simple Inheritance (only 1 item has cuts, or all cut items have equivalent cuts)
        if #edited_items <= 1 or all_identical then
          local template_item = edited_items[1]
          local template_fps = template_item.source_fps or project_fps
          if template_fps < EPSILON then template_fps = project_fps end
          local template_orig_src_native = (template_item.source_start_frame or 0.0) * (template_fps / timeline_fps)

          local normalized_template = {}
          for _, inst in ipairs(template_item.edit_instructions) do
            local tl_start = _round_half_up(inst.start_frame)
            local tl_end = _round_half_up(inst.end_frame)
            local tl_dur = tl_end - tl_start
            if tl_dur > 0 then
              local src_start = _round_half_up(inst.source_start_frame)
              local src_end = _round_half_up(inst.source_end_frame)
              local min_src = _source_frames_for_tl_dur(tl_dur, template_fps, timeline_fps)
              if (src_end - src_start) < min_src or
                  _deliverable_tl_dur(src_end - src_start, template_fps, timeline_fps) > tl_dur then
                src_end = src_start + min_src
              end
              table.insert(normalized_template, {
                source_start_frame = src_start,
                source_end_frame = src_end,
                start_frame = tl_start,
                end_frame = tl_end,
                enabled = inst.enabled == nil or inst.enabled,
              })
            end
          end
          if is_keep_silence then
            for i = 1, #normalized_template - 1 do
              normalized_template[i].end_frame = normalized_template[i + 1].start_frame
              local tl_dur = normalized_template[i].end_frame - normalized_template[i].start_frame
              local min_src = _source_frames_for_tl_dur(tl_dur, template_fps, timeline_fps)
              local cur_s = normalized_template[i].source_start_frame
              local next_s = normalized_template[i + 1].source_start_frame
              if (next_s - cur_s) < min_src or
                  _deliverable_tl_dur(next_s - cur_s, template_fps, timeline_fps) > tl_dur then
                normalized_template[i].source_end_frame = cur_s + min_src
              else
                normalized_template[i].source_end_frame = next_s
              end
            end
          end
          template_item.edit_instructions = normalized_template

          print("Info: Group " ..
            tostring(link_id) .. ": Applying template edits from item '" .. tostring(template_item.id) .. "'.")
          for _, target_item in ipairs(group_items) do
            if target_item.id ~= template_item.id then
              local new_instructions = {}
              local target_fps = target_item.source_fps or project_fps
              if target_fps < EPSILON then target_fps = project_fps end
              local target_orig_src_native = (target_item.source_start_frame or 0.0) * (target_fps / timeline_fps)
              local stagger_sec = ((template_item.start_frame or 0.0) - (target_item.start_frame or 0.0)) / timeline_fps

              for _, inst in ipairs(template_item.edit_instructions) do
                local tl_start = _round_half_up(inst.start_frame)
                local tl_end = _round_half_up(inst.end_frame)
                local tl_dur = tl_end - tl_start
                if tl_dur > 0 then
                  local rel_start_sec = (inst.source_start_frame - template_orig_src_native) / template_fps
                  local new_src_start = _round_half_up(
                    target_orig_src_native + (rel_start_sec + stagger_sec) * target_fps
                  )
                  local min_src = _source_frames_for_tl_dur(tl_dur, target_fps, timeline_fps)
                  table.insert(new_instructions, {
                    source_start_frame = new_src_start,
                    source_end_frame = new_src_start + min_src,
                    start_frame = tl_start,
                    end_frame = tl_end,
                    enabled = inst.enabled == nil or inst.enabled,
                  })
                end
              end

              if is_keep_silence then
                for i = 1, #new_instructions - 1 do
                  new_instructions[i].end_frame = new_instructions[i + 1].start_frame
                  local tl_dur = new_instructions[i].end_frame - new_instructions[i].start_frame
                  local min_src = _source_frames_for_tl_dur(tl_dur, target_fps, timeline_fps)
                  local cur_s = new_instructions[i].source_start_frame
                  local next_s = new_instructions[i + 1].source_start_frame
                  if (next_s - cur_s) < min_src or
                      _deliverable_tl_dur(next_s - cur_s, target_fps, timeline_fps) > tl_dur then
                    new_instructions[i].source_end_frame = cur_s + min_src
                  else
                    new_instructions[i].source_end_frame = next_s
                  end
                end
              end

              target_item.edit_instructions = new_instructions
              print("Info: Copied " ..
                tostring(#new_instructions) .. " edits to item '" .. tostring(target_item.id) .. "'.")
            end
          end
        -- Case 2: Complex Merge (multiple items have conflicting edits)
        else
          print("Warning: Group " .. tostring(link_id) ..
            ": Found " .. tostring(#edited_items) .. " items with conflicting edits. Performing complex merge.")
          local unified_tl_intervals = _unify_timeline_domain_intervals(edited_items, timeline_fps)
          local group_timeline_anchor = math.huge
          for _, item in ipairs(group_items) do
            group_timeline_anchor = math.min(group_timeline_anchor, item.start_frame or math.huge)
          end
          if group_timeline_anchor == math.huge then group_timeline_anchor = 0.0 end

          local final_timeline_segments, timeline_playhead = {}, _round_half_up(group_timeline_anchor)
          for _, edit in ipairs(unified_tl_intervals) do
            local is_enabled = edit[3]
            if is_keep_silence or is_enabled then
              local seg_dur = _round_half_up(edit[2] - edit[1])
              if seg_dur >= 1 then
                local tl_start = timeline_playhead
                local tl_end = timeline_playhead + seg_dur
                table.insert(final_timeline_segments, {
                  orig_tl_start = edit[1],
                  orig_tl_end = edit[2],
                  tl_start = tl_start,
                  tl_end = tl_end,
                  enabled = is_enabled,
                })
                timeline_playhead = tl_end
              end
            end
          end

          for _, item in ipairs(group_items) do
            local new_edit_instructions = {}
            local source_fps = item.source_fps or project_fps
            if source_fps < EPSILON then source_fps = project_fps end
            local orig_src_native = (item.source_start_frame or 0.0) * (source_fps / timeline_fps)
            local item_orig_tl_start = item.start_frame or 0.0
            for _, segment in ipairs(final_timeline_segments) do
              local tl_dur = segment.tl_end - segment.tl_start
              local rel_sec = (segment.orig_tl_start - item_orig_tl_start) / timeline_fps
              local source_start = _round_half_up(orig_src_native + rel_sec * source_fps)
              local min_src = _source_frames_for_tl_dur(tl_dur, source_fps, timeline_fps)
              table.insert(new_edit_instructions, {
                source_start_frame = source_start,
                source_end_frame = source_start + min_src,
                start_frame = segment.tl_start,
                end_frame = segment.tl_end,
                enabled = segment.enabled,
              })
            end

            if is_keep_silence then
              for i = 1, #new_edit_instructions - 1 do
                new_edit_instructions[i].end_frame = new_edit_instructions[i + 1].start_frame
                local tl_dur = new_edit_instructions[i].end_frame - new_edit_instructions[i].start_frame
                local min_src = _source_frames_for_tl_dur(tl_dur, source_fps, timeline_fps)
                local cur_s = new_edit_instructions[i].source_start_frame
                local next_s = new_edit_instructions[i + 1].source_start_frame
                if (next_s - cur_s) < min_src or
                    _deliverable_tl_dur(next_s - cur_s, source_fps, timeline_fps) > tl_dur then
                  new_edit_instructions[i].source_end_frame = cur_s + min_src
                else
                  new_edit_instructions[i].source_end_frame = next_s
                end
              end
            end

            item.edit_instructions = new_edit_instructions
            print("Info: Updated item '" ..
              tostring(item.id) ..
              "' in group " .. tostring(link_id) .. " with " .. #new_edit_instructions .. " merged edits.")
          end
        end
      end
    end
  end
end

-- =============================================================================
-- FINAL TIMELINE CREATION
-- =============================================================================
---
-- Applies 'edit_instructions' from a source project data (from Go) to the target (local).
-- @param target_project (table) The local project_data table.
-- @param source_project (table) The project_data table received from Go.
-- @return (table) The modified target_project table.
--
local function apply_edits_from_go(target_project, source_project)
  print("Applying edit instructions and link groups from Go...")
  local source_audio_items = source_project.timeline and source_project.timeline.audio_track_items or {}
  local source_video_items = source_project.timeline and source_project.timeline.video_track_items or {}
  local source_items_by_id = {}
  for _, item in ipairs(source_audio_items) do
    if item.id then
      source_items_by_id[item.id] = item
    end
  end
  for _, item in ipairs(source_video_items) do
    if item.id then
      source_items_by_id[item.id] = item
    end
  end

  if not next(source_items_by_id) then
    print("Warning: No items with IDs found in data from Go. No edits applied.")
    return target_project
  end

  local target_audio_items = target_project.timeline and target_project.timeline.audio_track_items or {}
  local target_video_items = target_project.timeline and target_project.timeline.video_track_items or {}
  local all_target_items = {}
  for _, i in ipairs(target_audio_items) do table.insert(all_target_items, i) end
  for _, i in ipairs(target_video_items) do table.insert(all_target_items, i) end

  local items_updated_count = 0
  for _, target_item in ipairs(all_target_items) do
    if target_item.id and source_items_by_id[target_item.id] then
      local source_item = source_items_by_id[target_item.id]
      if source_item.edit_instructions then
        target_item.edit_instructions = source_item.edit_instructions
      end
      target_item.link_group_id = source_item.link_group_id
      items_updated_count = items_updated_count + 1
    end
  end

  print("Finished applying edits. Updated " .. items_updated_count .. " timeline items.")
  return target_project
end

---
-- Verifies that the clips on the timeline match the expected state.
-- @param bmd_timeline (bmd.Timeline) The DaVinci Resolve timeline object.
-- @param expected_clips (table) A list of clip info tables that were intended to be appended.
-- @return (boolean) True if the timeline state is correct, false otherwise.
--
local function _verify_timeline_state(bmd_timeline, expected_clips)
  print("Verifying timeline state...")
  TRACKER:update_task_progress("verify", 1.0, "Verifying")

  local expected_cuts = {}
  for _, clip in ipairs(expected_clips) do
    local key = tostring(clip.mediaType) ..
        "-" .. tostring(clip.trackIndex) .. "-" .. tostring(_round_half_up(clip.recordFrame))
    expected_cuts[key] = (expected_cuts[key] or 0) + 1
  end

  local actual_video_items = get_items_by_tracktype("video", bmd_timeline)
  local actual_audio_items = get_items_by_tracktype("audio", bmd_timeline)
  local actual_counts = {}

  for _, item in ipairs(actual_video_items) do
    local key = "1-" .. tostring(item.track_index) .. "-" .. tostring(_round_half_up(item.start_frame))
    actual_counts[key] = (actual_counts[key] or 0) + 1
  end
  for _, item in ipairs(actual_audio_items) do
    local key = "2-" .. tostring(item.track_index) .. "-" .. tostring(_round_half_up(item.start_frame))
    actual_counts[key] = (actual_counts[key] or 0) + 1
  end

  local missing = {}
  for key, expected_count in pairs(expected_cuts) do
    local found_count = actual_counts[key] or 0
    if found_count < expected_count then
      table.insert(missing, { key = key, count = expected_count - found_count })
    end
  end

  if #missing == 0 then
    print("  - Verification successful. All expected clips matched exact integer frames.")
    TRACKER:complete_task("verify")
    return true
  else
    print("  - Verification FAILED. The following clips are missing:")
    for _, miss in ipairs(missing) do
      local parts = {}
      for part in string.gmatch(miss.key, "[^-]+") do table.insert(parts, part) end
      local media_type = tonumber(parts[1])
      local track_index = tonumber(parts[2])
      local frame = tonumber(parts[3])
      local track_type = (media_type == 1 and "video") or "audio"
      print("    - Missing " .. miss.count .. " clip(s) on " .. track_type .. " track " .. track_index ..
        " at frame " .. frame)
    end
    return false
  end
end

---
-- Groups clips, prepares a SINGLE batch of instructions for the API with a
-- mix of optimized (auto-linked) and standard clips.
-- @param timeline_items (table) A list of all timeline items to process.
-- @return (table, table) A tuple: (all_processed_clips, final_api_batch)
--
local function get_mpi_audio_channels_count(mpi, cache)
  if not mpi then return 0 end
  local mpi_id = mpi:GetClipProperty("File Path") or mpi:GetName() or tostring(mpi)
  if cache[mpi_id] then return cache[mpi_id] end
  local count = 0
  local val = mpi:GetClipProperty("Audio Ch")
  if val and val ~= "" and val ~= "None" then
    count = tonumber(val) or 0
  end
  cache[mpi_id] = count
  return count
end

local function is_group_auto_appendable(group, audio_channels_cache)
  if #group < 2 then return false end
  local first_clip = group[1].clip_info
  local mpi = first_clip.mediaPoolItem
  if not mpi then return false end

  local rec_frame = math.floor(first_clip.recordFrame + 0.5)
  local start_frame = math.floor(first_clip.startFrame + 0.5)
  local end_frame = math.floor(first_clip.endFrame + 0.5)

  for _, c in ipairs(group) do
    local ci = c.clip_info
    if ci.mediaPoolItem ~= mpi then return false end
    if math.floor(ci.recordFrame + 0.5) ~= rec_frame or
       math.floor(ci.startFrame + 0.5) ~= start_frame or
       math.floor(ci.endFrame + 0.5) ~= end_frame then
      return false
    end
  end

  local video_clips, audio_clips = {}, {}
  for _, c in ipairs(group) do
    if c.clip_info.mediaType == 1 then
      table.insert(video_clips, c)
    elseif c.clip_info.mediaType == 2 then
      table.insert(audio_clips, c)
    end
  end

  if #video_clips > 1 then return false end
  if #video_clips == 1 and video_clips[1].clip_info.trackIndex ~= 1 then return false end
  if #audio_clips == 0 then return false end

  local num_channels = get_mpi_audio_channels_count(mpi, audio_channels_cache)
  if num_channels <= 0 or #audio_clips ~= num_channels then return false end

  table.sort(audio_clips, function(a, b) return a.clip_info.trackIndex < b.clip_info.trackIndex end)
  for idx, c in ipairs(audio_clips) do
    local expected_track = idx
    local expected_channel = idx - 1
    if c.clip_info.trackIndex ~= expected_track then return false end
    if c.target_channel ~= nil and c.target_channel ~= expected_channel then return false end
  end

  return true
end

local function get_audio_item_ids(tl)
  local item_ids = {}
  if not tl then return item_ids end
  local track_count = tl:GetTrackCount("audio")
  for t = 1, track_count do
    local items = tl:GetItemListInTrack("audio", t) or {}
    for _, it in ipairs(items) do
      local uid = it:GetUniqueId()
      if uid and uid ~= "" then
        item_ids[uid] = true
      else
        item_ids[tostring(t) .. "_" .. tostring(it:GetStart()) .. "_" .. tostring(it:GetEnd())] = true
      end
    end
  end
  return item_ids
end

local function _append_clips_to_timeline(target_timeline, target_media_pool, timeline_items, tl_needs_clearing)
  local grouped_clips = {}
  local timeline_fps = (project_data and project_data.timeline and project_data.timeline.fps) or 30.0

  for _, item in ipairs(timeline_items) do
    if tl_needs_clearing and clip_is_uncut(item, timeline_fps) then
      print("Skipping uncut item '" .. (item.name or "Unnamed") .. "' from appending on cleared timeline.")
    elseif not item.bmd_item then
      print("Warning: Skipping item '" .. (item.name or "Unnamed") .. "' because it has no 'bmd_item'.")
    else
      local edits_to_append = item.edit_instructions or {}
      if not tl_needs_clearing and #edits_to_append == 0 then
        edits_to_append = { _make_native_uncut_instruction(item, timeline_fps) }
      end
      if #edits_to_append > 0 then
        if not item.bmd_mpi then item.bmd_mpi = item.bmd_item:GetMediaPoolItem() end
        if not item.bmd_mpi then
          print("Warning: Skipping item '" .. (item.name or "Unnamed") ..
                "' because its MediaPoolItem could not be found.")
        else
          local media_type = item.track_type == "video" and 1 or 2
          for _, edit in ipairs(edits_to_append) do
            local record_frame = _round_half_up(edit.start_frame or 0)
            local end_frame = _round_half_up(edit.end_frame or 0)
            local source_start = _round_half_up(edit.source_start_frame or 0)
            local source_end = _round_half_up(edit.source_end_frame or 0)

            if (end_frame - record_frame) >= 1 and source_end > source_start then
              local clip_info_for_api = {
                mediaPoolItem = item.bmd_mpi,
                startFrame = source_start,
                endFrame = source_end,
                recordFrame = record_frame,
                trackIndex = item.track_index,
                mediaType = media_type,
              }
              local link_id = item.link_group_id
              if not link_id then
                link_id = "unlinked_" .. tostring(item.id or tostring(item))
              end
              local link_key = tostring(link_id) .. "-" .. tostring(record_frame)
              local target_ch = nil
              if media_type == 2 and item.source_channel then
                target_ch = item.source_channel.channel_idx
              end
              local appended_clip = {
                clip_info = clip_info_for_api,
                link_key = link_key,
                enabled = edit.enabled == nil or edit.enabled,
                auto_linked = false,
                target_channel = target_ch,
                source_audio_mapping = item.source_audio_mapping,
              }
              if not grouped_clips[link_key] then grouped_clips[link_key] = {} end
              table.insert(grouped_clips[link_key], appended_clip)
            end
          end
        end
      end
    end
  end

  if not next(grouped_clips) then return {}, {} end

  local auto_linked_instructions = {}
  local independent_video_instructions = {}
  local independent_audio_by_track = {}
  local all_processed_clips = {}
  local audio_channels_cache = {}

  for link_key, group in pairs(grouped_clips) do
    if is_group_auto_appendable(group, audio_channels_cache) then
      print("Optimizing auto-append for link group " .. tostring(link_key))
      for _, clip in ipairs(group) do clip.auto_linked = true end
      local optimized_clip_info = {}
      for k, v in pairs(group[1].clip_info) do optimized_clip_info[k] = v end
      optimized_clip_info.trackIndex = nil
      local has_video = false
      for _, c in ipairs(group) do
        if c.clip_info.mediaType == 1 then has_video = true; break end
      end
      if has_video then
        optimized_clip_info.mediaType = nil
      else
        optimized_clip_info.mediaType = 2
      end
      table.insert(auto_linked_instructions, optimized_clip_info)
    else
      for _, clip in ipairs(group) do
        local media_type = clip.clip_info.mediaType
        if media_type == 1 then
          table.insert(independent_video_instructions, clip.clip_info)
        else
          local t_idx = clip.clip_info.trackIndex
          if not independent_audio_by_track[t_idx] then independent_audio_by_track[t_idx] = {} end
          table.insert(independent_audio_by_track[t_idx], clip)
        end
      end
    end
    for _, clip in ipairs(group) do table.insert(all_processed_clips, clip) end
  end

  table.sort(all_processed_clips, function(a, b) return a.clip_info.recordFrame < b.clip_info.recordFrame end)

  local BATCH_SIZE = 100
  local bmd_items_from_api = {}

  -- 1. Execute auto-linked instructions
  if #auto_linked_instructions > 0 then
    print("Appending " .. #auto_linked_instructions .. " auto-linked clip instructions...")
    for i = 1, #auto_linked_instructions, BATCH_SIZE do
      local chunk = {}
      for j = i, math.min(i + BATCH_SIZE - 1, #auto_linked_instructions) do
        table.insert(chunk, auto_linked_instructions[j])
      end
      local appended = target_media_pool:AppendToTimeline(chunk) or {}
      for _, item in ipairs(appended) do table.insert(bmd_items_from_api, item) end
    end
  end

  -- 2. Execute independent video instructions
  if #independent_video_instructions > 0 then
    print("Appending " .. #independent_video_instructions .. " independent video instructions...")
    for i = 1, #independent_video_instructions, BATCH_SIZE do
      local chunk = {}
      for j = i, math.min(i + BATCH_SIZE - 1, #independent_video_instructions) do
        table.insert(chunk, independent_video_instructions[j])
      end
      local appended = target_media_pool:AppendToTimeline(chunk) or {}
      for _, item in ipairs(appended) do table.insert(bmd_items_from_api, item) end
    end
  end

  -- 3. Execute independent audio instructions track by track
  local sorted_track_indices = {}
  for t_idx, _ in pairs(independent_audio_by_track) do
    table.insert(sorted_track_indices, t_idx)
  end
  table.sort(sorted_track_indices)

  for _, track_idx in ipairs(sorted_track_indices) do
    local clips_for_track = independent_audio_by_track[track_idx]
    if clips_for_track and #clips_for_track > 0 then
      print("Appending " .. #clips_for_track .. " independent audio clips on Track " .. tostring(track_idx) .. "...")
      local existing_ids = get_audio_item_ids(target_timeline)
      local insts = {}
      for _, c in ipairs(clips_for_track) do table.insert(insts, c.clip_info) end

      for i = 1, #insts, BATCH_SIZE do
        local chunk = {}
        for j = i, math.min(i + BATCH_SIZE - 1, #insts) do
          table.insert(chunk, insts[j])
        end
        local appended = target_media_pool:AppendToTimeline(chunk) or {}
        for _, item in ipairs(appended) do table.insert(bmd_items_from_api, item) end
      end

      -- Collect new items across all audio tracks
      local new_target_items = {}
      local spillover_items = {}
      local all_new_items = {}

      local track_count = target_timeline:GetTrackCount("audio")
      for t = 1, track_count do
        local items = target_timeline:GetItemListInTrack("audio", t) or {}
        for _, it in ipairs(items) do
          local uid = it:GetUniqueId()
          local fallback_id = tostring(t) .. "_" .. tostring(it:GetStart()) .. "_" .. tostring(it:GetEnd())
          if (uid and uid ~= "" and not existing_ids[uid]) or (not uid and not existing_ids[fallback_id]) then
            table.insert(all_new_items, it)
            if t == track_idx then
              table.insert(new_target_items, it)
            else
              table.insert(spillover_items, it)
            end
          end
        end
      end

      -- Unlink newly created items
      if #all_new_items > 0 then
        target_timeline:SetClipsLinked(all_new_items, false)
      end

      -- Delete spillovers
      if #spillover_items > 0 then
        target_timeline:DeleteClips(spillover_items)
      end

      -- Remap target items to desired channel using exact integer start frame
      local target_by_start = {}
      for _, it in ipairs(new_target_items) do
        target_by_start[_round_half_up(it:GetStart(true))] = it
      end
      for _, c in ipairs(clips_for_track) do
        local rf = _round_half_up(c.clip_info.recordFrame)
        local it = target_by_start[rf]
        if it then
          local mapping_str = c.source_audio_mapping
          if not mapping_str or mapping_str == "" then
            local ch = (c.target_channel or 0) + 1
            local mapping_obj = {
              track_mapping = {
                ["1"] = {
                  channel_idx = { ch },
                  type = "mono",
                  mute = false,
                }
              }
            }
            local ok, encoded = pcall(json.encode, mapping_obj)
            if ok and encoded then mapping_str = encoded end
          end
          if mapping_str and mapping_str ~= "" then
            it:SetSourceAudioChannelMapping(mapping_str)
          end
        end
      end
    end
  end

  return all_processed_clips, bmd_items_from_api
end

---
-- Appends clips to the timeline, using an optimized auto-linking method where
-- possible, and then manually links any remaining clips.
--
local function append_and_link_timeline_items(create_new, task_id)
  -- Preamble: Initial checks for project, timeline, etc. remain the same.
  if not timeline then
    send_result_with_alert("DaVinci Error", "Error initializing current timeline.", task_id)
    return false
  end
  if not project_data or not project_data.timeline then
    send_result_with_alert("DaVinci Error", "Project data is missing or malformed.", task_id)
    return false
  end
  if not project then
    send_result_with_alert("DaVinci Error", "Could not get current project.", task_id)
    return false
  end

  media_pool = project:GetMediaPool()
  if not media_pool then
    send_result_with_alert("DaVinci Error", "MediaPool object not available.", task_id)
    return false
  end

  local timeline_items = {}
  for _, item in ipairs(project_data.timeline.video_track_items or {}) do table.insert(timeline_items, item) end
  for _, item in ipairs(project_data.timeline.audio_track_items or {}) do table.insert(timeline_items, item) end

  local max_indices = { video = 0, audio = 0 }
  for _, item in ipairs(timeline_items) do
    if item.track_type and item.track_index then
      max_indices[item.track_type] = math.max(max_indices[item.track_type], item.track_index)
    end
  end
  local og_tl_name = project_data.timeline.name

  local target_timeline = timeline
  local tl_needs_clearing = not create_new

  if create_new then
    print("Creating a new timeline...")
    created_timelines[og_tl_name] = created_timelines[og_tl_name] or 1
    local retries = 0
    local fps_mismatch = project_data.timeline.fps ~= project_data.timeline.project_fps

    while retries < MAX_RETRIES do
      local index = created_timelines[og_tl_name]
      local timeline_name = string.format("%s-hc-%02d", og_tl_name, index)

      local valid_empty_timeline = media_pool:CreateEmptyTimeline(timeline_name)

      if valid_empty_timeline and fps_mismatch then
        print("Mismatched FPS detected. Deleting temporary timeline and using duplicate/rename strategy...")
        media_pool:DeleteTimelines({ valid_empty_timeline }) -- Clean up the one we just made.

        -- Now perform the "switcheroo" on the original timeline
        local backup_timeline = timeline:DuplicateTimeline()
        if not backup_timeline then
          send_result_with_alert("DaVinci Error", "Could not duplicate current timeline.", task_id)
          return false
        end
        timeline:SetName(timeline_name)
        backup_timeline:SetName(og_tl_name)

        project:SetCurrentTimeline(timeline)
        target_timeline = timeline
        tl_needs_clearing = true -- It's a duplicate, so it must be cleared.
        created_timelines[og_tl_name] = index + 1
        break                    -- Exit the retry loop
      elseif valid_empty_timeline then
        -- CASE 2: Name was available, and FPS is correct. This is the ideal path.
        print("Successfully created new empty timeline: " .. timeline_name)
        tl_needs_clearing = false -- It's already empty
        valid_empty_timeline:SetStartTimecode(project_data.timeline.start_timecode)
        target_timeline = valid_empty_timeline
        created_timelines[og_tl_name] = index + 1
        break -- Exit the retry loop
      else
        -- CASE 3: CreateEmptyTimeline failed, likely because the name is taken.
        print("Timeline '" .. timeline_name .. "' could not be created (likely exists). Retrying with new name...")
        created_timelines[og_tl_name] = index + 1
        retries = retries + 1
      end
    end

    if not target_timeline then
      send_result_with_alert("DaVinci Error", "Could not create a new timeline after " .. MAX_RETRIES .. " attempts.",
        task_id)
      return false
    end
    timeline = target_timeline -- Update global reference
  end

  if tl_needs_clearing then
    print("Clearing edited clips from existing timeline...")
    local all_clips_to_delete = {}
    local seen_items = {}
    for _, item in ipairs(timeline_items) do
      if item.bmd_item and not clip_is_uncut(item, project_data.timeline.fps) then
        if not seen_items[item.bmd_item] then
          seen_items[item.bmd_item] = true
          table.insert(all_clips_to_delete, item.bmd_item)
        end
      end
    end
    if #all_clips_to_delete > 0 then
      print("Deleting " .. #all_clips_to_delete .. " existing clips...")
      pcall(function()
        target_timeline:SetClipsLinked(all_clips_to_delete, false)
      end)
      target_timeline:DeleteClips(all_clips_to_delete)
    else
      print("No clips marked for deletion.")
    end
  end

  for track_type, required_count in pairs(max_indices) do
    local tracks_to_add = required_count - target_timeline:GetTrackCount(track_type)
    if tracks_to_add > 0 then
      for _ = 1, tracks_to_add do target_timeline:AddTrack(track_type) end
    end
  end
  print("Operating on timeline: '" .. target_timeline:GetName() .. "'")

  -- ... Append, Verify, and Link logic follows ...
  local success, num_retries, sleep_time = false, 4, 2.5
  for attempt = 1, num_retries do
    local processed_clips, bmd_items_from_api = _append_clips_to_timeline(
      target_timeline, media_pool, timeline_items, tl_needs_clearing
    )

    if #processed_clips == 0 then
      success = true; break
    end

    local expected_clip_infos = {}
    for _, item in ipairs(processed_clips) do table.insert(expected_clip_infos, item.clip_info) end

    if _verify_timeline_state(target_timeline, expected_clip_infos) then
      print("Verification successful. Proceeding to modify and link clips.")

      -- === START: NEW POST-VERIFICATION LOGIC ===

      -- 1. Build exact deterministic lookup map by (mediaType, trackIndex, recordFrame)
      local exact_lookup = {}
      for _, appended_clip in ipairs(processed_clips) do
        local clip_info = appended_clip.clip_info
        local rf = _round_half_up(clip_info.recordFrame)
        local key = tostring(clip_info.mediaType) ..
            "-" .. tostring(clip_info.trackIndex) .. "-" .. tostring(rf)
        exact_lookup[key] = appended_clip
      end

      -- 2. Get the fresh list of actual items from the timeline after appending.
      local actual_items = {}
      for _, item in ipairs(get_items_by_tracktype("video", target_timeline)) do table.insert(actual_items, item) end
      for _, item in ipairs(get_items_by_tracktype("audio", target_timeline)) do table.insert(actual_items, item) end

      local function get_matching_appended_clip(media_type, track_index, actual_start)
        local rf = _round_half_up(actual_start)
        local key = tostring(media_type) .. "-" .. tostring(track_index) .. "-" .. tostring(rf)
        return exact_lookup[key]
      end

      -- 4. Handle disabled clips by coloring them.
      local disabled_count = 0
      for _, item_dict in ipairs(actual_items) do
        local media_type = (item_dict.track_type == "video" and 1 or 2)
        local matched_clip = get_matching_appended_clip(media_type, item_dict.track_index, item_dict.start_frame)
        if matched_clip and not matched_clip.enabled then
          item_dict.bmd_item:SetClipColor("Violet")
          disabled_count = disabled_count + 1
        end
      end
      if disabled_count > 0 then
        print("Updated status for " .. disabled_count .. " clip(s).")
      end

      -- 5. Group the actual bmd_items by their original link_key for manual linking.
      local link_groups = {}
      for _, item_dict in ipairs(actual_items) do
        local media_type = (item_dict.track_type == "video" and 1 or 2)
        local matched_clip = get_matching_appended_clip(media_type, item_dict.track_index, item_dict.start_frame)
        if matched_clip then
          local link_key = matched_clip.link_key
          if not link_groups[link_key] then link_groups[link_key] = {} end
          table.insert(link_groups[link_key], item_dict.bmd_item)
        end
      end

      -- 6. Perform manual linking on groups.
      TRACKER:update_task_progress("link", 1.0, "Linking clips...")
      local groups_to_link = {}
      for key, clips in pairs(link_groups) do
        if not string.match(tostring(key), "^unlinked_") then
          table.insert(groups_to_link, { key = key, clips = clips })
        end
      end

      if #groups_to_link == 0 then
        print("No clips required manual linking.")
      else
        print("Performing manual linking for " .. #groups_to_link .. " groups...")
        for i, group in ipairs(groups_to_link) do
          if #group.clips >= 2 then
            target_timeline:SetClipsLinked(group.clips, true)
          end
          if i % 10 == 1 then
            local percentage = (i / #groups_to_link) * 100
            TRACKER:update_task_progress("link", percentage, "Linking clips...")
          end
        end
      end

      TRACKER:complete_task("link")
      print("✅ Operation completed successfully.")
      if project and target_timeline then
        project:SetCurrentTimeline(target_timeline)
      end
      success = true
      break
      -- === END: NEW POST-VERIFICATION LOGIC ===
    else
      print("Attempt " .. attempt .. " failed. Rolling back changes...")
      if #bmd_items_from_api > 0 then target_timeline:DeleteClips(bmd_items_from_api, false) end
      if attempt < num_retries then
        if create_new then
          local all_current_items = {}
          for t = 1, target_timeline:GetTrackCount("video") do
            for _, it in ipairs(target_timeline:GetItemListInTrack("video", t) or {}) do
              table.insert(all_current_items, it)
            end
          end
          for t = 1, target_timeline:GetTrackCount("audio") do
            for _, it in ipairs(target_timeline:GetItemListInTrack("audio", t) or {}) do
              table.insert(all_current_items, it)
            end
          end
          if #all_current_items > 0 then
            target_timeline:DeleteClips(all_current_items)
          end
        end
        if os_type == "Windows" then
          ffi.C.Sleep(sleep_time * 1000)     -- FFI call is silent and takes milliseconds
        else
          os.execute("sleep " .. sleep_time) -- Standard on Unix-like systems
        end
        sleep_time = sleep_time + 1.5
      end
    end
  end

  if not success then
    print("❌ Operation failed after all retries.")
    local alert_title = "Append / Link Error"
    local alert_message = "Operation failed after all retries."
    send_result_with_alert(
      alert_title, alert_message, task_id
    )
    return false
  end
  return true
end

--- @param sync boolean
--- @param task_id string|nil
local function main(sync, task_id)
  if not resolve_obj then
    resolve_obj = get_resolve()
  end

  if not resolve_obj then
    local alert_title = "Resolve Not Found"
    local alert_message = "This script must be run inside DaVinci Resolve."
    local alert_severity = "error"
    send_result_with_alert(alert_title, alert_message, task_id, alert_severity)
    return
  end

  pm = resolve_obj:GetProjectManager()
  if not pm then
    project = nil
    local alert_title = "DaVinci Resolve Error"
    local message = "Could not connect to DaVinci Resolve. Is it running?"
    send_result_with_alert(alert_title, message, task_id, "error")
    return
  end

  project = pm:GetCurrentProject()
  if not project then
    project_data = nil
    media_pool = nil
    timeline = nil
    local alert_title = "No open project"
    local alert_message = "Please open a project and a timeline."
    send_result_with_alert(alert_title, alert_message, task_id, "error")
    return
  end

  timeline = project:GetCurrentTimeline()
  if not timeline then
    project_data = nil
    local title = "No timeline"
    local msg = "Please open a timeline."
    send_result_with_alert(title, msg, task_id, "error")
    return
  end

  local input_otio_path = path_join(TEMP_DIR, "temp-timeline.otio")
  if sync or not project_data then
    print("syncing project data...")
    local success, err = get_project_data(project, timeline)
    if not success then
      local alert_title = "Project Data Error"
      local alert_message = "Failed to gather project data: " .. (err or "Unknown error")
      send_result_with_alert(alert_title, alert_message, task_id, "error")
      return
    end
    print("Project data gathered successfully.")

    if project_data and sync then
      -- Export timeline to OTIO format before sending taskResult (takes ~4ms)
      local otio_path = ""
      local export_ok = pcall(export_timeline_to_otio, timeline, input_otio_path)
      if export_ok then
        print("Exported timeline to OTIO in " .. input_otio_path)
        otio_path = input_otio_path
      else
        print("Failed to export timeline to OTIO")
      end

      local payload = {
        status = "success",
        taskID = task_id,
        message = "Sync successful!",
        data = project_data,
        otioPath = otio_path
      }
      send_message_to_go("taskResult", payload, task_id)

      if export_ok then
        send_message_to_go("otioExported", { status = "success", otioPath = input_otio_path }, task_id)
      else
        send_message_to_go("otioExported", { status = "error", otioPath = input_otio_path, message = "Failed to export OTIO" }, task_id)
      end
      return
    end
  end

  -- If not syncing, we are making the final timeline
  if not sync then
    --- [TRACKER] Start the progress tracking for a non-sync operation
    TRACKER:start_new_run(TASKS, task_id)
    TRACKER:update_task_progress("prepare", 0.1, "Preparing")

    -- This is the new step: unify the edits before creating the timeline
    unify_linked_items_in_project_data(input_otio_path)
    --- [TRACKER] Update and complete the 'prepare' task
    TRACKER:update_task_progress("prepare", 50.0, "Unifying edits")
    TRACKER:complete_task("prepare")

    print("Proceeding to create final timeline...")
    if not append_and_link_timeline_items(make_new_timeline, task_id) then
      return
    end
    TRACKER:complete_task("append")

    local response_payload = {
      status = "success",
      taskID = task_id,
      message = "Edit successful!"
    }
    send_message_to_go("taskResult", response_payload, task_id)
  end
end


local function set_timecode(time_value)
  if not resolve_obj then
    print("Resolve not found. Cannot set playhead.")
    return
  end

  if not timeline then
    print("No timeline found. Cannot set playhead.")
    return
  end

  local success = timeline:SetCurrentTimecode(time_value)
  if not success then
    print("Failed to set playhead to: " .. time_value)
    return false
  else
    print("Playhead set to: " .. time_value)
    return true
  end
end


AUTH_TOKEN = uuid() or ""
if AUTH_TOKEN ~= "" then
  AUTH_TOKEN = "HushCut-" .. AUTH_TOKEN
end

print("AUTH TOKEN: " .. AUTH_TOKEN)
if go_app_path and free_port then
  print("Found HushCut executable at: " .. go_app_path)
  print("Found free port: " .. free_port)

  local hushcut_command
  local token_env_var = "HUSHCUT_AUTH_TOKEN"

  if os_type == "Windows" then
    local command_line = string.format(
      "%s --python-port=%s",
      quote(go_app_path),
      free_port
    )
    local env = { [token_env_var] = AUTH_TOKEN }

    print("Starting HushCut app with command: " .. command_line)
    execute_hidden_with_env(command_line, env)
  else
    if os_type == "Linux" then
      hushcut_command = string.format(
        "env %s=%s GDK_BACKEND=x11 %s --python-port=%s &",
        token_env_var, AUTH_TOKEN, quote(go_app_path), free_port
      )
    else -- OSX
      hushcut_command = string.format(
        "%s=%s %s --python-port=%s &",
        token_env_var, AUTH_TOKEN, quote(go_app_path), free_port
      )
    end
    print("Starting HushCut app with command: " .. hushcut_command)
    os.execute(hushcut_command)
  end

  local server_command = quote(lua_helper_path) .. " --lua-helper" .. " --port=" .. free_port .. " 2>&1"
  print("Starting http server with command: " .. server_command)
  local handle = popen_hidden(server_command, os_type)
  if not handle then
    print("Failed to start http server.")
    return
  end

  local req_auth = ""
  for line in handle:lines() do
    print("server output: " .. line)

    if line:find("---- Incoming Request ----") then
      -- reset auth for new request
      req_auth = ""
    end

    if line:find("Header: Authorization: Bearer") then
      req_auth = line:match("Authorization: Bearer (.*)")
      print("request auth is:<" .. req_auth .. ">")
    end

    -- try to parse the line as JSON
    local json_data = nil
    local params = nil
    local task_id = nil
    if line:find("Body: {") then
      local json_str = line:match("Body: (.*)")
      if json_str then
        -- luacheck: ignore _pos
        local json_data_parsed, _pos, err = json.decode(json_str, 1, nil)
        json_data = json_data_parsed
        if err then
          print("Error parsing JSON: " .. tostring(err))
        end
      else
        print("No JSON found in line: " .. line)
      end
    end

    if json_data then
      params = json_data.params
    end

    if params and params.taskId then
      task_id = params.taskId
    end

    local auth_passed = false
    if req_auth == AUTH_TOKEN then
      auth_passed = true
    else
      print("auth failed")
    end

    if json_data and json_data.go_server_port then
      print("Register endpoint called.")
      go_server_port = json_data.go_server_port
      print("Go server port detected: " .. go_server_port)
    elseif auth_passed and json_data and json_data.command then
      local command = json_data.command
      print("Command detected: " .. command)
      if command == "sync" then
        send_message_to_go("taskAck", { message = "started sync" }, task_id)
        main(true, task_id)
      elseif command == "makeFinalTimeline" then
        print("Make final timeline command detected.")
        if params and params.projectData then
          if project_data then
            project_data = apply_edits_from_go(project_data, params.projectData)
          else
            -- If there's no local project data, we can't apply edits.
            -- A sync should happen first.
            send_result_with_alert("Sync Required", "Please sync with the timeline before applying edits.", task_id)
          end
          make_new_timeline = params.makeNewTimeline or false
          print("Creating final timeline with makeNewTimeline = " .. tostring(make_new_timeline))
          send_message_to_go("taskAck", { message = "started makeFinalTimeline" }, task_id)
          main(false, task_id) -- Call main to execute the timeline creation
        else
          send_result_with_alert("Data Error", "makeFinalTimeline command received without projectData.", task_id)
        end
      elseif auth_passed and command == "saveProject" then
        if not pm then
          main(true)
        end
        if pm and project then
          pm:SaveProject()
          print("Project saved.")
          send_message_to_go("taskResult", { status = "success", message = "Project saved!" }, task_id)
        else
          send_result_with_alert("Error", "No project is open to save.", task_id)
        end
      elseif auth_passed and command == "setPlayhead" then
        if params then
          local time_value = params.time
          if time_value and set_timecode(time_value) then
            print("Setting playhead to: " .. time_value)
            -- ack serves as result, final response here
            send_message_to_go("taskAck", { message = "set playhead" }, task_id)
          end
        end
      end
    end
  end

  -- This code will be executed *after* the Go process has shut down.
  print("Go http server has shut down. Exiting Lua script.")

  -- Closing the handle is good practice. It also returns the process status.
  handle:close()

  os.exit(0)
elseif not go_app_path then
  print("HushCut executable not found.")
else
  print("Could not find a free port.")
end
