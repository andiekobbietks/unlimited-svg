"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";
const xmlParser = new DOMParser();
const xmlWriter = new XMLSerializer();

function parseSVG(source) {
  let doc = xmlParser.parseFromString(source, "image/svg+xml");
  if (doc.documentElement.localName === "svg" && !doc.documentElement.namespaceURI &&
      !doc.documentElement.hasAttribute("xmlns")) {
    doc = xmlParser.parseFromString(source.replace(/^<svg\b/, '<svg xmlns="' + SVG_NS + '"'), "image/svg+xml");
  }
  const root = doc.documentElement;
  return root.localName === "svg" && root.namespaceURI === SVG_NS && !doc.querySelector("parsererror") ? root : null;
}

function viewportLength(length) {
  const value = length.baseVal;
  // A detached percentage or font-relative length has no enclosing viewport.
  return (value.unitType === 1 || (value.unitType >= 5 && value.unitType <= 10)) && value.value > 0 ? value.value : 0;
}

function originalCanvas(root, frame) {
  const {width, height, resolution, left, top, fitWidth, fitHeight} = frame;
  const box = root.viewBox.baseVal;
  let mw = viewportLength(root.width);
  let mh = viewportLength(root.height);
  if (box.width > 0 && box.height > 0) {
    mw ||= mh ? mh * box.width / box.height : box.width;
    mh ||= mw * box.height / box.width;
  }
  mw ||= resolution;
  mh ||= resolution;
  const k = Math.min(resolution / mw, resolution / mh);
  const sx = width / fitWidth, sy = height / fitHeight;
  const nativeAspect = mw * height === mh * width;
  const tx = nativeAspect ? 0 : ((resolution - mw * k) / 2 - left) * sx;
  const ty = nativeAspect ? 0 : ((resolution - mh * k) / 2 - top) * sy;
  const number = n => String(Number(n.toPrecision(14)));
  const transform = 'translate(' + number(tx) + ' ' + number(ty) + ') scale(' +
                    number(nativeAspect ? width / mw : k * sx) + ' ' + number(nativeAspect ? height / mh : k * sy) + ')';

  const doc = root.ownerDocument;
  let id = "svg-canvas-crop", suffix = 0;
  while (doc.getElementById(id)) id = "svg-canvas-crop-" + (++suffix);
  // Preserve the original viewport, definitions and percentage coordinates inside the global transform.
  root.setAttribute("width", number(mw));
  root.setAttribute("height", number(mh));
  root.removeAttribute("x");
  root.removeAttribute("y");
  return '<svg xmlns="' + SVG_NS + '" width="' + width + '" height="' + height +
    '" viewBox="0 0 ' + width + ' ' + height + '" overflow="hidden">\n' +
    '<defs><clipPath id="' + id + '" clipPathUnits="userSpaceOnUse"><rect width="' + width +
    '" height="' + height + '"/></clipPath></defs>\n' +
    '<g clip-path="url(#' + id + ')"><g transform="' + transform + '">\n' +
    xmlWriter.serializeToString(root) + '\n</g></g>\n</svg>';
}

const commandSize = {M:2, L:2, H:1, V:1, C:6, S:4, Q:4, T:2, A:7, Z:0};
const numberToken = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;

// Commit only whole path segments or point pairs. The last number can still grow in the next token.
function geometryPrefix(value, points) {
  let pos = 0, count = 0, end = 0, command = points ? "L" : "";
  while (pos < value.length) {
    const c = value[pos];
    if (/[\s,]/.test(c)) { pos++; continue; }
    const letter = c.toUpperCase();
    if (!points && Object.hasOwn(commandSize, letter)) {
      if (count) break;
      command = letter;
      pos++;
      if (command === "Z") { end = pos; command = ""; }
      continue;
    }
    if (!command) break;
    if (command === "A" && (count === 3 || count === 4)) {
      if (c !== "0" && c !== "1") break;
      pos++;
    } else {
      numberToken.lastIndex = pos;
      const token = numberToken.exec(value);
      if (!token || numberToken.lastIndex === value.length || /[eE]/.test(value[numberToken.lastIndex])) break;
      pos = numberToken.lastIndex;
    }
    if (++count === commandSize[command]) { end = pos; count = 0; }
  }
  return value.slice(0, end);
}

function unfinishedShape(tag) {
  const shape = /^<(path|polyline|polygon)(?=\s)/.exec(tag);
  if (!shape) return "";
  const geometry = shape[1] === "path" ? "d" : "points";
  const attr = /\s+([^\s=<>/]+)\s*=\s*(["'])/y;
  let end = shape[0].length, hasGeometry = false;
  while (end < tag.length) {
    attr.lastIndex = end;
    const match = attr.exec(tag);
    if (!match) break;
    const quote = match[2], start = attr.lastIndex, close = tag.indexOf(quote, start);
    if (close < 0) {
      if (match[1] !== geometry) break;
      const prefix = geometryPrefix(tag.slice(start), geometry === "points");
      return prefix ? tag.slice(0, start) + prefix + quote + "/>" : "";
    }
    hasGeometry ||= match[1] === geometry;
    end = close + 1;
  }
  return hasGeometry ? tag.slice(0, end) + "/>" : "";
}

// Track complete XML tags once; temporary tag closures belong only to preview images.
class StreamingSVG {
  start = -1;
  pos = 0;
  stack = [];
  done = false;
  invalid = false;
  previous = "";

  snapshot(text) {
    if (this.invalid || this.done) return null;
    if (this.start < 0) {
      this.start = text.search(/<svg(?=[\s/>])/);
      if (this.start < 0) return null;
      this.pos = this.start;
    }
    let end = this.pos, tail = "";
    while (this.pos < text.length) {
      const open = text.indexOf("<", this.pos);
      if (open < 0) { end = text.length; break; }
      end = open;
      const special = text.startsWith("<!--", open) ? "-->" : text.startsWith("<![CDATA[", open) ? "]]>" :
        text.startsWith("<?", open) ? "?>" : "";
      let next;
      if (special) {
        const close = text.indexOf(special, open + 2);
        if (close < 0) break;
        next = close + special.length;
      } else {
        const token = /<(\/?)([\w:.-]+)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/y;
        token.lastIndex = open;
        const tag = token.exec(text);
        if (!tag) { tail = unfinishedShape(text.slice(open)); break; }
        if (tag[1]) {
          if (this.stack.pop() !== tag[2]) { this.invalid = true; return null; }
        } else if (!tag[0].endsWith("/>")) {
          this.stack.push(tag[2]);
        }
        next = token.lastIndex;
      }
      this.pos = end = next;
      if (!this.stack.length) { this.done = true; break; }
    }
    if (!this.stack.length && !this.done) return null;
    const candidate = text.slice(this.start, end) + tail + this.stack.slice().reverse().map(n => "</" + n + ">").join("");
    if (candidate === this.previous) return null;
    this.previous = candidate;
    const root = parseSVG(candidate);
    if (!root) return null;
    const shapes = root.querySelectorAll("path,rect,circle,ellipse,line,polygon,polyline,text,image,use,foreignObject");
    return Array.from(shapes).some(el => !el.closest("defs,clipPath,mask,pattern,marker,symbol,filter")) ? root : null;
  }
}
