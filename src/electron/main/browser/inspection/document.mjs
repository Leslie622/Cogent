/** 固定查询在 guest 的隔离世界运行，DOM 节点留在当前文档。 */
export function installDocumentQueries() {
  const ids = new WeakMap();
  const nodes = new Map();
  const secretNodes = new WeakSet();
  let nextId = 0;
  function id(node) {
    const value = ids.get(node) ?? ++nextId;
    ids.set(node, value);
    nodes.delete(value);
    nodes.set(value, new WeakRef(node));
    if (nodes.size > 4096) nodes.delete(nodes.keys().next().value);
    return value;
  }
  function lookup(value) {
    const node = nodes.get(value)?.deref();
    if (node?.isConnected) return node;
    nodes.delete(value);
  }
  const clean = (value, limit) => value.replace(/\s+/gu, " ").trim().slice(0, limit);
  const asBox = ({ x, y, width, height }) => ({ x, y, width, height });
  const isFrame = (element) => element.localName === "iframe" || element.localName === "frame";
  const sensitive = 'input[type="password"],input[type="hidden"],input[autocomplete="one-time-code"],[data-cogent-private]';
  const privateZone = '[data-cogent-private]';
  const nativeShadowHost = 'article,aside,blockquote,body,div,footer,h1,h2,h3,h4,h5,h6,header,main,nav,p,section,span';
  const hiddenText = "script,style,noscript,template,svg title,svg desc";
  const action = 'button,a[href],summary,input,label,select,textarea,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="menuitem"],[role="tab"],[role="option"],[role="switch"],[role="searchbox"],[role="combobox"]';
  const boundary = 'main,section,article,fieldset,form,tr,li,[role="region"],[role="row"],[role="dialog"]';
  const styles = [
    "color",
    "background-color",
    "font-size",
    "font-weight",
    "font-family",
    "line-height",
    "text-align",
    "display",
    "gap",
    "padding",
    "margin",
    "border-top-width",
    "border-top-style",
    "border-top-color",
    "border-radius",
    "box-sizing"
  ];
  function parent(element) {
    const root = element.getRootNode();
    return element.assignedSlot ?? element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  function ancestors(element) {
    const chain = [];
    for (let node = element; node && chain.length < 64; node = parent(node)) chain.push(node);
    return chain;
  }
  function visible(node) {
    return node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !ancestors(node).some((element) => element.matches('[hidden],[aria-hidden="true"]') || getComputedStyle(element).visibility !== "visible");
  }
  const isSecretMasked = (node) => {
    if (!(node instanceof Element)) return false;
    if (secretNodes.has(node) || node.matches(sensitive)) return true;
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node.isContentEditable) {
      const security = getComputedStyle(node).getPropertyValue('-webkit-text-security');
      return security !== '' && security !== 'none';
    }
    return false;
  };
  const protectedNode = (node) => ancestors(node).some(isSecretMasked);
  const inPrivateZone = (node) => ancestors(node).some((element) => element.matches(privateZone));
  function readText(root, limit) {
    if (protectedNode(root)) return "";
    let result = "";
    const queue = [root];
    for (let visited = 0; queue.length > 0 && result.length < limit && visited < 512; visited++) {
      const node = queue.pop();
      if (node instanceof Text) {
        result += node.data.slice(0, limit - result.length) + " ";
        continue;
      }
      if (!(node instanceof Element) || node.matches(sensitive + "," + hiddenText) || node !== root && !visible(node)) continue;
      const children = node instanceof HTMLSlotElement ? node.assignedNodes({ flatten: true }) : (node.shadowRoot ?? node).childNodes;
      for (let i = Math.min(children.length, 512) - 1; i >= 0; i--) queue.push(children[i]);
    }
    return clean(result, limit);
  }
  function name(element, text) {
    if (inPrivateZone(element)) return element.localName === 'input' ? '输入框' : '编辑区域';
    const labelled = element.getAttribute("aria-labelledby")?.split(/\s+/).slice(0, 6).map((key) => element.getRootNode().getElementById?.(key)).flatMap((node) => node && visible(node) && !inPrivateZone(node) ? [readText(node, 160)] : []).join(" ");
    const buttonValue = element instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(element.type) ? element.value : '';
    const safeText = isSecretMasked(element) ? '' : text;
    return clean(labelled || element.getAttribute("aria-label") || element.getAttribute("alt") || buttonValue || safeText || element.getAttribute("title") || element.getAttribute("placeholder") || "", 160);
  }
  function role(element) {
    const explicit = element.getAttribute("role")?.match(/^[a-z][a-z0-9-]{0,39}(?=\s|$)/u)?.[0];
    if (explicit) return explicit;
    if (element.matches("a[href]")) return "link";
    if (element.matches("button,summary,input[type=button],input[type=submit],input[type=reset]")) return "button";
    if (element.matches("input[type=search]")) return "searchbox";
    if (element.matches("input[type=checkbox],input[type=radio]")) return element.type;
    if (element.matches("input,textarea,[contenteditable]")) return "textbox";
    if (element.matches("h1,h2,h3,h4,h5,h6")) return "heading";
    return element.localName === "img" ? "img" : element.localName;
  }
  function framePoint(point, root = document) {
    let node = root.elementFromPoint(point.x, point.y) ?? void 0;
    while (node?.shadowRoot) {
      const inner = node.shadowRoot.elementFromPoint(point.x, point.y);
      if (!inner || inner === node) break;
      node = inner;
    }
    return node;
  }
  function details(element, full = true) {
    const chain = ancestors(element);
    const section = inPrivateZone(element) ? undefined : chain.find((part) => part.matches(boundary));
    const headingOf = (root) => {
      if (!root) return "";
      const node = root.querySelector('legend,h1,h2,h3,h4,h5,h6,caption,[role="heading"]');
      return node && visible(node) ? readText(node, 120) : "";
    };
    const nearestHeading = inPrivateZone(element) ? "" : (() => {
      for (let i = 0; i < Math.min(chain.length, 6); i++) {
        const part = chain[i];
        if (part === document.body || part === document.documentElement) break;
        const text = headingOf(part);
        if (text) return text;
      }
      return "";
    })();
    const context = clean([
      section?.getAttribute("aria-label"),
      headingOf(section) || nearestHeading,
      section?.matches('tr,[role="row"],li') ? readText(section, 140) : ""
    ].filter(Boolean).join(" / "), 180);
    const key = ["id", "data-testid", "data-qa", "data-test", "data-cy", "data-key", "name"].map((attr) => {
      const value = element.getAttribute(attr);
      return value ? attr + "=" + value.slice(0, 128) : "";
    }).filter(Boolean).join("|");
    const form = !inPrivateZone(element) && element.closest ? element.closest('form') : null;
    const formKey = form ? clean([
      form.getAttribute("id"),
      form.getAttribute("name"),
      form.getAttribute("action")
    ].filter(Boolean).join("|"), 160) : "";
    const domPath = (() => {
      const segs = [];
      for (let node = element; node && node !== document.documentElement && segs.length < 16; node = parent(node)) {
        if (!(node instanceof Element)) continue;
        if (node.id && /^[a-zA-Z][\w-]{0,63}$/.test(node.id)) {
          segs.unshift(node.localName + "#" + node.id);
          break;
        }
        const host = parent(node);
        let idx = 1;
        if (host) {
          for (const sib of host.children) {
            if (sib === node) break;
            if (sib.localName === node.localName) idx++;
          }
        }
        segs.unshift(node.localName + ":nth-of-type(" + idx + ")");
      }
      return segs.join(">").slice(0, 320);
    })();
    const row = inPrivateZone(element) ? undefined : chain.find((part) => part.matches('tr,[role="row"],li'));
    const rowKey = row
      ? clean([row.getAttribute("data-row-key"), row.getAttribute("data-key"), row.getAttribute("id"), row.querySelector('th,td,[role="rowheader"],[role="cell"]') && readText(row.querySelector('th,td,[role="rowheader"],[role="cell"]'), 80)].filter(Boolean).join("|"), 120)
      : "";
    const text = readText(element, 480);
    const box = asBox(element.getBoundingClientRect());
    const computed = full ? getComputedStyle(element) : void 0;
    const clips = full ? chain.slice(1).flatMap((node) => {
      const css = getComputedStyle(node);
      return css.overflowX === "visible" && css.overflowY === "visible" || node === document.body || node === document.documentElement ? [] : [asBox(node.getBoundingClientRect())];
    }) : [];
    return {
      id: id(element),
      tag: element.localName.toLowerCase().slice(0, 64),
      role: role(element),
      name: name(element, text),
      text,
      context,
      key,
      ...(formKey && { formKey }),
      ...(domPath && { domPath }),
      rowKey,
      nearby: context || (section ? readText(section, 160) : ""),
      box,
      clips,
      styles: computed ? Object.fromEntries(styles.map((prop) => [prop, computed.getPropertyValue(prop).slice(0, 100)])) : {}
    };
  }
  function caret(point) {
    const node = framePoint(point);
    if (!node || protectedNode(node)) return null;
    const root = node.getRootNode();
    const result = document.caretPositionFromPoint(point.x, point.y, root instanceof ShadowRoot ? { shadowRoots: [root] } : void 0);
    if (result?.offsetNode instanceof Text) return textPosition(result.offsetNode, result.offset);
    if (root instanceof ShadowRoot) return null;
    const range = document.caretRangeFromPoint(point.x, point.y);
    return range && textPosition(range.startContainer, range.startOffset);
  }
  function textPosition(node, offset) {
    if (!(node instanceof Text) || !node.parentElement || protectedNode(node.parentElement) || !visible(node.parentElement)) return null;
    return { id: id(node), offset };
  }
  function rangeEndpoint(container, offset, end) {
    if (container instanceof Text) return textPosition(container, offset);
    const child = container.childNodes.item(end ? offset - 1 : offset);
    if (!child) return null;
    if (child instanceof Text) return textPosition(child, end ? child.length : 0);
    const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
    let position = null;
    for (let i = 0; i < 512; i++) {
      const node = walker.nextNode();
      if (!node) return position;
      const candidate = textPosition(node, end ? node.length : 0);
      if (candidate && !end) return candidate;
      if (candidate) position = candidate;
    }
    return null;
  }
  function textParts(element) {
    if (protectedNode(element)) return [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const parts = [];
    let offset = 0;
    for (let count = 0; count < 2048; count++) {
      const node = walker.nextNode();
      if (!node) return parts;
      const owner = node.parentElement;
      if (!owner || owner.closest(hiddenText) || protectedNode(owner) || !visible(owner)) continue;
      if (offset + node.length > 65536) return [];
      parts.push({ node, start: offset, end: offset + node.length });
      offset += node.length;
    }
    return [];
  }
  function sliceText(element, parts, start, end) {
    if (start >= end || end > (parts.at(-1)?.end ?? 0)) return null;
    const rects = [];
    let text = "";
    for (const part of parts) {
      if (start >= part.end || end <= part.start) continue;
      const left = Math.max(start - part.start, 0), right = Math.min(end - part.start, part.node.length);
      text += part.node.data.slice(left, right);
      const range = new Range();
      range.setStart(part.node, left);
      range.setEnd(part.node, right);
      for (const rect of range.getClientRects()) if (rect.width > 0 && rect.height > 0) rects.push(asBox(rect));
      if (rects.length > 32) return null;
    }
    if (text.trim() && rects.length) return { element: details(element), start, end, text, rects };
    return null;
  }
  function selectedText(first, last) {
    const a = lookup(first.id), b = lookup(last.id);
    if (!(a instanceof Text) || !(b instanceof Text) || a.getRootNode() !== b.getRootNode() || !a.parentElement || !b.parentElement) return null;
    if (first.offset < 0 || first.offset > a.length || last.offset < 0 || last.offset > b.length) return null;
    const block = ancestors(a.parentElement).find((node) => node.getRootNode() === a.getRootNode() && node.contains(b) && (node === a.parentElement && a === b || getComputedStyle(node).display !== "inline"));
    if (!block) return null;
    const parts = textParts(block);
    const left = parts.find((part) => part.node === a), right = parts.find((part) => part.node === b);
    if (!left || !right) return null;
    const start = left.start + first.offset, end = right.start + last.offset;
    return sliceText(block, parts, Math.min(start, end), Math.max(start, end));
  }
  function scan(visitor) {
    const roots = [document];
    let count = 0;
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (++count > 12e3 || visitor(node) === false) return false;
        if (node.shadowRoot) roots.push(node.shadowRoot);
      }
    }
    return true;
  }
  function visibleContent() {
    const fragments = [];
    let characters = 0, visited = 0;
    const complete = scan((element) => {
      for (const child of element.childNodes) {
        if (++visited > 24000) return false;
        if (!(child instanceof Text) || !child.data.trim() || element.matches(hiddenText) ||
            protectedNode(element) || !visible(element)) continue;
        if (child.length > 16000) return false;
        const text = child.data.replace(/\s+/gu, ' ').trim();
        if (!text) continue;
        characters += text.length + 1;
        if (characters > 16000) return false;
        fragments.push(text);
      }
    });
    return complete ? fragments.join(' ') : null;
  }
  const intersects = (a, b) => a.width > 0 && a.height > 0 && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  function effectPadding(css, part, isSelf) {
    let pad = 0;
    const expandFrom = (value, multiplier) => {
      if (!value || value === 'none') return;
      const px = value.match(/-?\d+(?:\.\d+)?px/g);
      if (!px) { pad = Math.max(pad, 24); return; }
      for (const token of px) {
        const n = Math.abs(parseFloat(token));
        if (Number.isFinite(n)) pad = Math.max(pad, Math.ceil(n * multiplier));
      }
    };
    if (css.filter && css.filter !== 'none') expandFrom(css.filter, 2);
    if (css.textShadow && css.textShadow !== 'none') expandFrom(css.textShadow, 1.5);
    if (isSelf && css.boxShadow && css.boxShadow !== 'none') expandFrom(css.boxShadow, 1.5);
    if (typeof part.getAnimations === 'function' && part.getAnimations().some(animation => animation.playState === 'running')) {
      pad = Math.max(pad, isSelf ? 16 : 8);
    }
    if (isSelf) {
      for (const pseudo of ['::before', '::after']) {
        const content = getComputedStyle(part, pseudo).content;
        if (content && content !== 'none' && content !== 'normal') pad = Math.max(pad, 12);
      }
    }
    return Math.min(pad, 64);
  }
  function risks(box) {
    const masks = [], frames = [], possibleShadowHosts = [];
    const range = new Range();
    const effectPads = new Map();
    let textNodes = 0;
    function addMask(rect, pad = 0) {
      if (rect.width <= 0 || rect.height <= 0) return true;
      const expanded = pad > 0
        ? { x: rect.x - pad, y: rect.y - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 }
        : asBox(rect);
      if (intersects(expanded, box)) masks.push(expanded);
      return masks.length <= 256;
    }
    const complete = scan((node) => {
      const protectedElement = protectedNode(node);
      if (protectedElement) {
        let localPad = 0;
        for (const part of ancestors(node)) {
          let partPad = effectPads.get(part);
          if (partPad === undefined) {
            const css = getComputedStyle(part);
            // 倒影会把像素绘制到完全镜像的远端区域，无法用控件附近的小边距覆盖。
            if (css.webkitBoxReflect && css.webkitBoxReflect !== 'none') return false;
            partPad = effectPadding(css, part, false);
            effectPads.set(part, partPad);
          }
          localPad = Math.max(localPad, partPad);
          if (part === node) {
            localPad = Math.max(localPad, effectPadding(getComputedStyle(part), part, true));
          }
        }
        for (const rect of node.getClientRects()) if (!addMask(rect, localPad)) return false;
        // display:contents、溢出、绝对定位及跨行文字的像素不一定落在父元素盒内。
        for (const child of node.childNodes) {
          if (++textNodes > 24000) return false;
          if (!(child instanceof Text) || !child.length) continue;
          range.selectNodeContents(child);
          for (const rect of range.getClientRects()) if (!addMask(rect, localPad)) return false;
        }
        return;
      }
      const unknownShadow = !node.shadowRoot && (node.localName.includes('-') || node.matches(nativeShadowHost));
      if (!isFrame(node) && !unknownShadow) return;
      const rect = asBox(node.getBoundingClientRect());
      if (!intersects(rect, box)) return;
      if (isFrame(node)) frames.push({ id: id(node), box: rect });
      else possibleShadowHosts.push({ id: id(node), box: rect });
      if (masks.length + frames.length + possibleShadowHosts.length > 256) return false;
    });
    return { masks, frames, possibleShadowHosts, complete };
  }
  function adjacent(point, direction) {
    const choices = [];
    scan((node) => {
      if (!node.matches(action + ",h1,h2,h3,p,img,canvas,iframe") || !visible(node)) return;
      const { x, y, width, height } = node.getBoundingClientRect();
      const p = { x: x + width / 2, y: y + height / 2 };
      if (p.x < 0 || p.y < 0 || p.x >= innerWidth || p.y >= innerHeight || !node.contains(framePoint(p) ?? null)) return;
      if (!choices.some((q) => Math.hypot(p.x - q.x, p.y - q.y) < 3)) choices.push(p);
      if (choices.length >= 256) return false;
    });
    choices.sort((a, b) => a.y - b.y || a.x - b.x);
    const current = point ? choices.findIndex((p) => Math.hypot(point.x - p.x, point.y - p.y) <= 3) : -1;
    if (!choices.length) return null;
    return choices[current < 0 ? direction > 0 ? 0 : choices.length - 1 : (current + direction + choices.length) % choices.length];
  }
  // 输入框值仅在 Main 比较。允许操作密码/验证/付款等可见控件；密码明文不回传到观察快照与正文摘要。
  // 保留 disabled/readOnly 状态字段让模型区分「预填锁定」与「空框」，不直接丢弃控件信息。
  function field(node) {
    if (!(node instanceof HTMLElement) || !visible(node) ||
        ancestors(node).some(part => part.matches('[data-cogent-private],[inert],[hidden]'))) return null;
    const focused = node.getRootNode().activeElement === node;
    const disabled = node.matches(':disabled,[aria-disabled="true"]');
    const readOnly = (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) && node.readOnly;
    const common = { focused, value: '', checked: false, ...(disabled && { disabled: true }), ...(readOnly && { readOnly: true }), ...(protectedNode(node) && { sensitive: true }) };
    if (node instanceof HTMLAnchorElement && node.hasAttribute('href')) {
      const target = (node.getAttribute('target') || document.querySelector('base[target]')?.getAttribute('target') || '_self').toLowerCase();
      const linkTarget = target === '_blank' ? 'new-tab' : ['_self', '_parent', '_top'].includes(target) ? 'same-tab' : 'named-window';
      return { ...common, type: node.hasAttribute('download') ? 'download' : 'link', href: node.href, linkTarget };
    }
    if (node.matches('button,summary,input[type="button"],input[type="submit"],input[type="reset"],[role="button"],[role="tab"],[role="menuitem"],[role="option"],[role="switch"]')) return { ...common, type: 'button' };
    if (node instanceof HTMLInputElement && (node.type === 'checkbox' || node.type === 'radio'))
      return { ...common, type: node.type, checked: node.checked };
    if (node instanceof HTMLInputElement && node.type === 'file')
      return { ...common, type: 'file', accept: node.accept.slice(0, 128), files: node.files.length, ...(node.multiple && { multiple: true }) };
    if (node instanceof HTMLSelectElement && !node.multiple) {
      const enabledOptions = Array.from(node.options).filter(o => !o.matches(':disabled,[hidden]'));
      const selected = node.options[node.selectedIndex] ?? node.selectedOptions[0];
      return {
        ...common,
        type: 'select',
        value: selected?.label || selected?.text || node.value || '',
        selectedValue: selected?.value ?? node.value ?? '',
        optionCount: enabledOptions.length,
        options: enabledOptions.slice(0, 150).map(o => (o.label || o.text || o.value).slice(0, 128))
      };
    }
    if (node instanceof HTMLTextAreaElement || (node instanceof HTMLInputElement && ['text', 'password', 'search', 'url', 'number', 'date', 'email', 'tel'].includes(node.type)))
      return node.value.length <= 4096 ? { ...common, type: node.type, value: node.value } : null;
    const isEditableBody = node.localName === 'body' && node.ownerDocument?.designMode === 'on';
    if ((isEditableBody || (node.isContentEditable && node.hasAttribute('contenteditable'))) &&
        !node.querySelector('[data-cogent-private],input,textarea,select,[contenteditable]')) {
      const value = node.innerText.replace(/\r\n/g, '\n');
      return value.length <= 4096 ? { ...common, type: 'editable', value } : null;
    }
    return null;
  }
  const commands = {
    field: value => field(lookup(value)),
    chosenFile: value => {
      const node = lookup(value);
      if (!(node instanceof HTMLInputElement) || field(node)?.type !== "file") return null;
      const list = Array.from(node.files).map(f => ({ name: f.name, size: f.size }));
      const first = list[0];
      return { count: list.length, name: first?.name, size: first?.size, files: list };
    },
    setDate: (value, date) => {
      const node = lookup(value);
      if (!(node instanceof HTMLInputElement) || field(node)?.type !== 'date' || !field(node)?.focused) return false;
      const candidate = node.cloneNode(false);
      candidate.value = date;
      if (candidate.value !== date || !candidate.validity.valid) return false;
      node.value = date;
      node.dispatchEvent(new Event('input', { bubbles: true }));
      if (node.isConnected) node.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    focusControl: (value, select) => {
      const node = lookup(value);
      if (!(node instanceof HTMLElement) || !visible(node) || node.matches(':disabled,[aria-disabled="true"]') ||
          ancestors(node).some(part => part.matches('[data-cogent-private],[inert],[hidden]'))) return false;
      node.focus({ preventScroll: true });
      const focused = node.getRootNode().activeElement === node;
      if (select && focused) {
        const isEditableBody = node.localName === 'body' && node.ownerDocument?.designMode === 'on';
        if (isEditableBody || (node.isContentEditable && node.hasAttribute('contenteditable'))) {
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        } else if ((node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) && !node.readOnly) node.select();
      }
      return node.getRootNode().activeElement === node;
    },
    setOption: (value, label) => {
      const node = lookup(value);
      if (!(node instanceof HTMLSelectElement) || node.getRootNode().activeElement !== node || node.matches(':disabled,[aria-disabled="true"]')) return false;
      const enabled = Array.from(node.options).filter(o => !o.matches(':disabled,[hidden]'));
      const byLabel = enabled.filter(o => o.label === label || o.text === label);
      const choices = byLabel.length > 0 ? byLabel : enabled.filter(o => o.value === label);
      if (choices.length !== 1) return false;
      node.selectedIndex = choices[0].index;
      node.dispatchEvent(new Event('input', { bubbles: true }));
      if (node.isConnected) node.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    markSecret: value => {
      const node = lookup(value);
      if (!(node instanceof Element)) return false;
      secretNodes.add(node);
      return true;
    },
    blurControl: value => {
      const node = lookup(value);
      if (!field(node)?.focused) return false;
      node.blur();
      return true;
    },
    receipt: () => {
      const nodes = Array.from(document.querySelectorAll('[role="status"],[data-receipt],output')).filter(visible);
      return nodes.length === 1 ? readText(nodes[0], 180) : '';
    },
    viewport: () => {
      const viewport = visualViewport;
      const visibleWidth = viewport?.width ?? innerWidth, visibleHeight = viewport?.height ?? innerHeight;
      const scrollbars = document.compatMode === 'BackCompat' ? document.body : document.documentElement;
      const scale = viewport?.scale ?? 1;
      return {
        width: innerWidth,
        height: innerHeight,
        offsetX: viewport?.offsetLeft ?? 0,
        offsetY: viewport?.offsetTop ?? 0,
        visibleWidth,
        visibleHeight,
        // Chromium 的 visualViewport 不含普通滚动条，guest 位图和主壳覆盖层包含它们。
        surfaceWidth: visibleWidth + Math.max(0, innerWidth - (scrollbars?.clientWidth ?? innerWidth)) / scale,
        surfaceHeight: visibleHeight + Math.max(0, innerHeight - (scrollbars?.clientHeight ?? innerHeight)) / scale,
        scrollX,
        scrollY,
        locked: Boolean(document.pointerLockElement || document.fullscreenElement)
      };
    },
    headings: () => Array.from(document.querySelectorAll('h1,[role="heading"][aria-level="1"]')).slice(0, 8).flatMap((node) => visible(node) ? [readText(node, 180)] : []),
    visibleContent,
    isFocused: value => {
      const node = lookup(value);
      if (!node?.isConnected) return false;
      let root = node.getRootNode();
      if (root.activeElement !== node) return false;
      while (root instanceof ShadowRoot) {
        const host = root.host;
        const parentRoot = host.getRootNode();
        if (parentRoot.activeElement !== host) return false;
        root = parentRoot;
      }
      return true;
    },
    focusedElement: () => {
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      if (!active || active === document.body || active === document.documentElement) return null;
      return {
        id: id(active),
        tag: active.localName.toLowerCase(),
        frame: isFrame(active),
        editable: active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement || active.isContentEditable,
        multiline: active instanceof HTMLTextAreaElement || active.isContentEditable
      };
    },
    pageMeta: () => ({
      title: clean(document.title || '', 160),
      url: location.href,
      readyState: document.readyState,
      scrollX,
      scrollY,
      scrollWidth: document.documentElement?.scrollWidth ?? innerWidth,
      scrollHeight: document.documentElement?.scrollHeight ?? innerHeight
    }),
    visibleText: (limit = 6000, offset = 0, tailLimit = 0) => {
      const blocks = new Set(['address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'td', 'th', 'tr', 'ul']);
      const parts = [];
      let total = 0, collected = 0, hasMore = false, prevBreak = true;
      let tailBuf = '';
      const tailCap = tailLimit > 0 ? Math.min(tailLimit, 1200) : 0;
      const push = (piece) => {
        if (!piece) return;
        const pieceStart = total;
        total += piece.length;
        if (tailCap > 0) {
          tailBuf += piece;
          if (tailBuf.length > tailCap * 3) tailBuf = tailBuf.slice(-tailCap * 2);
        }
        if (pieceStart >= offset + limit) {
          hasMore = true;
          return;
        }
        const sliceStart = Math.max(0, offset - pieceStart);
        const sliceEnd = Math.min(piece.length, offset + limit - pieceStart);
        if (sliceEnd > sliceStart) {
          parts.push(piece.slice(sliceStart, sliceEnd));
          collected += sliceEnd - sliceStart;
        }
        if (total > offset + limit) hasMore = true;
      };
      const queue = [document.body ?? document.documentElement];
      const maxVisited = 12000;
      let visited = 0;
      for (; queue.length > 0 && visited < maxVisited; visited++) {
        if (tailCap === 0 && total > offset + limit + 2048) { hasMore = true; break; }
        const node = queue.pop();
        if (!node) continue;
        if (node === '\n') {
          if (!prevBreak && total > 0) { push('\n'); prevBreak = true; }
          continue;
        }
        if (node instanceof Text) {
          const value = node.data.replace(/\s+/gu, ' ').trim();
          if (value) {
            push((!prevBreak && total > 0 ? ' ' : '') + value);
            prevBreak = false;
          }
          continue;
        }
        if (!(node instanceof Element) || node.matches(hiddenText) || node.matches('input[type="password"],input[type="hidden"],input[autocomplete="one-time-code"],[data-cogent-private]') || !visible(node)) continue;
        if (node.localName === 'br') { if (!prevBreak && total > 0) { push('\n'); prevBreak = true; } continue; }
        const isBlock = blocks.has(node.localName);
        if (isBlock) queue.push('\n');
        const children = node instanceof HTMLSlotElement ? node.assignedNodes({ flatten: true }) : (node.shadowRoot ?? node).childNodes;
        for (let i = Math.min(children.length, 512) - 1; i >= 0; i--) queue.push(children[i]);
        if (isBlock) queue.push('\n');
      }
      if (queue.length > 0 && !hasMore) hasMore = true;
      const text = parts.join('').replace(/\n{3,}/g, '\n\n').trim();
      const truncated = hasMore || offset + collected < total;
      const tail = tailCap > 0 && offset === 0 && total > limit + 40
        ? tailBuf.slice(-tailCap).replace(/\n{3,}/g, '\n\n').trim()
        : '';
      return { text, ...(tail && { tail }), totalLength: total, offset, ...(truncated && { nextOffset: offset + collected }), truncated };
    },
    scrollContainer: (value, x, y) => {
      const node = lookup(value);
      for (const element of node ? ancestors(node) : []) {
        const css = getComputedStyle(element);
        const horizontal = x && ["auto", "scroll"].includes(css.overflowX) && (x < 0 ? element.scrollLeft > 0 : element.scrollLeft + element.clientWidth < element.scrollWidth - 1);
        const vertical = y && ["auto", "scroll"].includes(css.overflowY) && (y < 0 ? element.scrollTop > 0 : element.scrollTop + element.clientHeight < element.scrollHeight - 1);
        if (!horizontal && !vertical) continue;
        const left = element.scrollLeft, top = element.scrollTop;
        element.scrollBy({ left: horizontal ? x : 0, top: vertical ? y : 0, behavior: "instant" });
        if (element.scrollLeft !== left || element.scrollTop !== top) return true;
      }
      const left = scrollX, top = scrollY;
      scrollBy({ left: x, top: y, behavior: "instant" });
      return left !== scrollX || top !== scrollY;
    },
    dirty: () => !scan((node) => {
      if (node instanceof HTMLInputElement && node.type !== "hidden") {
        if (node.type === "checkbox" || node.type === "radio") return node.checked === node.defaultChecked;
        return node.value === node.defaultValue;
      }
      if (node instanceof HTMLTextAreaElement) return node.value === node.defaultValue;
      if (node instanceof HTMLSelectElement) {
        const index = Array.from(node.options).findIndex(option => option.defaultSelected);
        return node.multiple ? Array.from(node.options).every(option => option.selected === option.defaultSelected) :
          node.selectedIndex === Math.max(0, index);
      }
    }),
    controls: (options) => {
      const includeFields = Boolean(options && options.includeFields);
      const elements = [];
      const seen = new Set();
      let truncated = false;
      const primarySelector = action + ',[contenteditable]:not([contenteditable="false"]),[role="textbox"],h1,h2,h3,[role="status"]';
      const hardSkip = new Set(['html', 'body', 'script', 'style', 'noscript', 'template', 'svg', 'path', 'g', 'defs', 'use']);
      const skipContainer = new Set([...hardSkip, 'ul', 'ol', 'dl', 'nav', 'main', 'header', 'footer', 'aside', 'section', 'article', 'table', 'thead', 'tbody', 'tfoot', 'form', 'fieldset']);
      const isOversized = (rect) => {
        const vpArea = Math.max(0, innerWidth * innerHeight);
        return vpArea > 0 && rect.width * rect.height > vpArea * 0.4;
      };
      scan((node) => {
        const isDesignBody = node.localName === 'body' && node.ownerDocument?.designMode === 'on';
        if ((!isDesignBody && !node.matches(primarySelector)) ||
            node.matches('input[type="hidden"]') ||
            ancestors(node).some(part => part.hasAttribute('data-cogent-private')) || !visible(node)) return;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        if (elements.length >= 512) { truncated = true; return false; }
        const item = details(node);
        const f = includeFields || isDesignBody ? field(node) : undefined;
        if (node.labels?.length) item.name = readText(node.labels[0], 80) || item.name;
        if ((f ?? field(node))?.type === 'editable' && node.hasAttribute('aria-label')) item.name = clean(node.getAttribute('aria-label'), 80);
        if (includeFields) item.field = f;
        seen.add(node);
        elements.push(item);
      });
      const maxFallbacks = Math.min(40, Math.max(0, 512 - elements.length));
      if (maxFallbacks > 0) {
        const fallbacks = new Set();
        const nativeInteractive = action + ',[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="spinbutton"]';
        let added = 0;
        scan((node) => {
          if (added >= maxFallbacks) return false;
          if (seen.has(node) || hardSkip.has(node.localName) || node.matches(nativeInteractive + ',input[type="hidden"]')) return;
          const chain = ancestors(node);
          if (chain.slice(1).some(part => fallbacks.has(part) || part.matches(nativeInteractive))) return;
          const tabAttr = node.getAttribute('tabindex');
          const explicitClickable = node.hasAttribute('onclick') || (tabAttr !== null && tabAttr.trim() !== '' && Number.isInteger(Number(tabAttr)) && Number(tabAttr) >= 0);
          const css = getComputedStyle(node);
          if (css.pointerEvents === 'none') return;
          let visualClickable = false;
          if (!explicitClickable && !skipContainer.has(node.localName) && css.cursor === 'pointer') {
            const p = parent(node);
            if (!(p instanceof Element)) visualClickable = true;
            else {
              const pcss = getComputedStyle(p);
              visualClickable = pcss.cursor !== 'pointer' || skipContainer.has(p.localName) || isOversized(p.getBoundingClientRect());
            }
          }
          if (!explicitClickable && !visualClickable) return;
          if (protectedNode(node) || !visible(node)) return;
          if (node.querySelector?.(nativeInteractive)) return;
          const rect = node.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || isOversized(rect)) return;
          const rawLabel = clean(node.getAttribute('aria-label') || node.getAttribute('title') || node.getAttribute('alt') || readText(node, 81), 81);
          if (!rawLabel || rawLabel.length > 80) return;
          fallbacks.add(node);
          const item = details(node);
          item.name = rawLabel;
          item.clickable = true;
          if (includeFields) item.field = null;
          elements.push(item);
          added++;
        });
      }
      return { elements, complete: !truncated, truncated };
    },
    address: () => ({ url: location.href, timeOrigin: performance.timeOrigin }),
    hit: (point, level) => {
      const node = framePoint(point);
      if (!node) return null;
      const chain = ancestors(node).slice(0, 24);
      const preferred = chain.findIndex((element) => element.matches(action));
      const index = level === -1 ? Math.max(0, preferred) : Math.min(level, chain.length - 1);
      return { element: details(chain[index]), depth: chain.length, level: index, ...isFrame(node) && { frame: id(node) } };
    },
    caret,
    text: selectedText,
    selected: () => {
      const selection = getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
      const range = selection.getRangeAt(0);
      const a = rangeEndpoint(range.startContainer, range.startOffset, false);
      const b = rangeEndpoint(range.endContainer, range.endOffset, true);
      return a && b ? selectedText(a, b) : null;
    },
    textAt: (value, start, end) => {
      const node = lookup(value);
      return node instanceof Element ? sliceText(node, textParts(node), start, end) : null;
    },
    sensitive: risks,
    frames: () => {
      const frames = [];
      const complete = scan((element) => {
        if (isFrame(element)) frames.push({ id: id(element), box: asBox(element.getBoundingClientRect()) });
        if (frames.length > 128) return false;
      });
      return complete ? frames : null;
    },
    enumerate: (tag, limit) => {
      const elements = [];
      const complete = scan((node) => {
        if (node.localName === tag && visible(node)) elements.push(details(node, false));
        if (elements.length > limit) return false;
      });
      return { elements: elements.slice(0, limit), complete };
    },
    next: adjacent,
    inspect: (value) => {
      const node = lookup(value);
      return node instanceof Element && visible(node) ? details(node) : null;
    },
    contains: (parentId, childId) => {
      const node = lookup(parentId), candidate = lookup(childId);
      return candidate instanceof Element && Boolean(node && ancestors(candidate).includes(node));
    },
    scroll: (point, x, y) => {
      const node = framePoint(point);
      for (const element of node ? ancestors(node) : []) {
        const css = getComputedStyle(element);
        const horizontal = x && ["auto", "scroll"].includes(css.overflowX) && (x < 0 ? element.scrollLeft > 0 : element.scrollLeft + element.clientWidth < element.scrollWidth - 1);
        const vertical = y && ["auto", "scroll"].includes(css.overflowY) && (y < 0 ? element.scrollTop > 0 : element.scrollTop + element.clientHeight < element.scrollHeight - 1);
        if (!horizontal && !vertical) continue;
        const left = element.scrollLeft, top = element.scrollTop;
        element.scrollBy({ left: horizontal ? x : 0, top: vertical ? y : 0, behavior: "instant" });
        if (element.scrollLeft !== left || element.scrollTop !== top) return true;
      }
      const left = scrollX, top = scrollY;
      scrollBy({ left: x, top: y, behavior: "instant" });
      return left !== scrollX || top !== scrollY;
    },
    reveal: (value, block = 'nearest') => {
      const node = lookup(value);
      if (!(node instanceof Element)) return false;
      node.scrollIntoView({ block, inline: "nearest", behavior: "instant" });
      return true;
    }
  };
  return { commands, lookup };
}
