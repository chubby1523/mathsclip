/**
 * Unified math DOM detection and LaTeX extraction across:
 * - KaTeX (.katex-display, .katex)
 * - MathJax v3/v4 (mjx-container + main-world stamps + assistive MathML fallback)
 * - MathJax v2 (.MathJax_Display, .MJXc-display, .MathJax, .mjx-chtml + <script type="math/tex">)
 * - Wikipedia / Wikiwand math images (.mwe-math-element, img.mwe-math-fallback-image-*)
 * - Standalone MathML (<math> with TeX <annotation> or alttext)
 */
(function initExtractors(root) {
  const CopyMath = (root.CopyMath = root.CopyMath || {});
  const SYNC_EVENT = "copy-math:sync";

  // One list per renderer; every check below is built from these.
  const KATEX_CLASSES = ["katex-display", "katex"];
  const MATHJAX2_CLASSES = ["MathJax_Display", "MJXc-display", "MathJax", "mjx-chtml"];
  const WIKI_CLASSES = [
    "mwe-math-element",
    "mwe-math-fallback-image-inline",
    "mwe-math-fallback-image-display",
    "mwe-math-fallback-image-block",
  ];
  const toSelector = (classes) => classes.map((c) => `.${c}`);
  // Matched in code, not a selector: in CSS, img[alt="\oiint"] would read the backslash as an escape.
  const WIKI_INTEGRALS = new Set(["\\oint", "\\oiint", "\\oiiint"]);

  const MATH_ROOT_SELECTOR = [
    ...toSelector(KATEX_CLASSES),
    "mjx-container",
    ...toSelector(MATHJAX2_CLASSES),
    ...toSelector(WIKI_CLASSES),
    "img.latex",
    'img[src*="latex.codecogs.com"]',
    'img[src*="latex.php"]',
    "[data-latex]",
    "[data-tex]",
    "[data-math]",
    "[data-xpm-copy-root]",
    "math",
    ".texhtml",
    "span.nowrap", // only Wikipedia integral templates count; others are climbed past
  ].join(",");

  const WIKI_IMAGE_SELECTOR =
    "img.mwe-math-fallback-image-inline, img.mwe-math-fallback-image-display, img.mwe-math-fallback-image-block, img[data-mathml]";

  const INLINE_TAGS = new Set([
    "span", "a", "b", "i", "em", "strong", "small", "sub", "sup", "code", "mark", "u", "s", "q", "cite", "abbr", "label",
  ]);

  const BOOLEAN_FLAG_VALUES = new Set(["", "true", "false", "inline", "display", "block"]);

  function requestMainWorldSync() {
    if (typeof document !== "undefined" && typeof CustomEvent === "function") {
      document.dispatchEvent(new CustomEvent(SYNC_EVENT));
    }
  }

  /**
   * Strips MediaWiki/Wikipedia display wrappers like `{\displaystyle x^2}` -> `x^2`.
   * @param {string} raw
   * @returns {string}
   */
  function cleanWikiTex(raw) {
    let text = String(raw || "").trim();
    if (!text) return "";
    const wrappedMatch = text.match(
      /^\{\s*\\(?:displaystyle|textstyle|scriptstyle|scriptscriptstyle)\s+([\s\S]*)\}$/
    );
    if (wrappedMatch) {
      text = wrappedMatch[1].trim();
    }
    return text.replace(/^\\(?:displaystyle|textstyle)\s+/, "").trim();
  }

  function toElement(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement || null;
  }

  // Container that can hold several math roots (used to climb to the outermost one).
  const CONTAINER_SELECTOR = [
    "mjx-container",
    ...toSelector([...KATEX_CLASSES, ...MATHJAX2_CLASSES, "mwe-math-element"]),
  ].join(", ");

  const tagOf = (el) => (el.tagName ? el.tagName.toLowerCase() : "");
  const hasAnyClass = (el, classes) => classes.some((c) => el.classList?.contains(c));

  function isWikiMath(el) {
    return hasAnyClass(el, WIKI_CLASSES) || (tagOf(el) === "img" && Boolean(el.hasAttribute?.("data-mathml")));
  }

  function isLegacyImage(el) {
    if (tagOf(el) !== "img") return false;
    const src = el.getAttribute?.("src") || "";
    return (
      Boolean(el.classList?.contains("latex")) ||
      src.includes("latex.codecogs.com") ||
      src.includes("latex.php")
    );
  }

  function isKnownMathContainer(el) {
    return (
      isMathJaxRoot(el) || hasAnyClass(el, KATEX_CLASSES) || isWikiMath(el) || isLegacyImage(el)
    );
  }

  /**
   * Finds the outermost valid math root element for `node` (ignoring nested wrappers
   * like `.katex` inside `.katex-display` or `<math>` inside `.katex` / `mjx-container`,
   * and skipping false-positive `[data-math="true"]` containers or bare `<math>` without TeX).
   */
  function findMathRoot(node) {
    let cur = toElement(node);
    while (cur && typeof cur.closest === "function") {
      const candidate = cur.closest(MATH_ROOT_SELECTOR);
      if (!candidate) return null;

      // KaTeX rendered without its MathML (NotebookLM) has no TeX inside, but the wrapper's
      // data-math holds it: <span data-math="..."><span class="katex">.
      if (hasAnyClass(candidate, KATEX_CLASSES)) {
        const wrap = candidate.parentElement?.closest("[data-latex], [data-tex], [data-math]");
        if (wrap && !readTexAnnotation(wrap) && extractDataAttributeMath(wrap)) return wrap;
      }

      // Climb to outermost display math or MathJax container first.
      const outerContainer =
        candidate.closest(".katex-display, .MathJax_Display, .MJXc-display") ||
        candidate.closest("mjx-container");
      if (outerContainer) return outerContainer;

      const outerGoogle = candidate.closest("[data-xpm-copy-root]");
      if (outerGoogle) return outerGoogle;

      // The pieces of a Wikipedia integral template belong to the whole equation.
      const outerIntegral = candidate.closest("span.nowrap");
      if (outerIntegral && extractWikiIntegral(outerIntegral)) return outerIntegral;

      const outerWiki = candidate.closest(".mwe-math-element");
      if (outerWiki) {
        if (outerWiki.tagName?.toLowerCase() === "g") {
          cur = outerWiki.parentElement;
          continue;
        }
        return outerWiki;
      }

      const parentContainer = candidate.parentElement?.closest(CONTAINER_SELECTOR);
      if (parentContainer) return findMathRoot(parentContainer);

      const tag = candidate.tagName ? candidate.tagName.toLowerCase() : "";
      if (
        tag === "math" &&
        !readTexAnnotation(candidate) &&
        !candidate.getAttribute("alttext")?.trim() &&
        !readDataMwMath(candidate) &&
        !mathmlToLatex(candidate)
      ) {
        cur = candidate.parentElement;
        continue;
      }

      if (
        tag !== "math" &&
        !isKnownMathContainer(candidate) &&
        !extractDataAttributeMath(candidate) &&
        !extractTexHtml(candidate)
      ) {
        cur = candidate.parentElement;
        continue;
      }

      return candidate;
    }
    return null;
  }

  function readTexAnnotation(scopeEl) {
    if (!scopeEl || typeof scopeEl.querySelector !== "function") return "";
    const annotation =
      scopeEl.querySelector('annotation[encoding="application/x-tex"]') ||
      scopeEl.querySelector('annotation[encoding="application/x-latex"]') ||
      // Skip text/plain: that's spoken text ("x equals ..."), e.g. Google's overlay MathML.
      Array.from(scopeEl.querySelectorAll("annotation")).find(
        (a) => !(a.getAttribute("encoding") || "").startsWith("text/plain")
      );
    return annotation?.textContent ? annotation.textContent.trim() : "";
  }

  function readDataMwMath(scopeEl) {
    if (!scopeEl) return null;
    let target = scopeEl.hasAttribute?.("data-mw")
      ? scopeEl
      : scopeEl.querySelector?.("[data-mw]");
    if (!target) {
      // Wikidata-linked equations (<math qid=…>): the TeX sits on another element sharing the
      // same Parsoid `about` id. Look it up in the page, which also works for a copied fragment.
      const about = scopeEl.getAttribute?.("about") || scopeEl.querySelector?.("[about]")?.getAttribute("about");
      if (about && /^#mwt\d+$/.test(about)) {
        target = scopeEl.ownerDocument?.querySelector?.(`[about="${about}"][data-mw]`);
      }
    }
    const rawJson = target?.getAttribute?.("data-mw");
    if (!rawJson) return null;
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed?.name !== "math" || typeof parsed?.body?.extsrc !== "string") {
        return null;
      }
      const tex = cleanWikiTex(parsed.body.extsrc);
      if (!tex) return null;
      return {
        tex,
        displayMode:
          parsed?.attrs?.display === "block" ||
          target.getAttribute?.("display") === "block" ||
          Boolean(target.classList?.contains("mwe-math-element-block")),
      };
    } catch {
      return null;
    }
  }

  // Wikipedia's {{oint}} / {{oiint}} / {{oiiint}}: a <span class="nowrap"> holding an image of the
  // integral sign (alt="\oiint") between separate <math> pieces, the subscript in a shifted span.
  // Read the pieces in page order. (data-mw has the template call too, but not when it's nested in another template.)
  function extractWikiIntegral(box) {
    const images = Array.from(box.querySelectorAll?.("img") || []);
    if (tagOf(box) !== "span" || !images.some((img) => WIKI_INTEGRALS.has(img.getAttribute("alt")))) return null;
    const pieces = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        if (node.textContent.trim()) throw new Error("text between the pieces");
        return;
      }
      if (node.nodeType !== 1 || tagOf(node) === "mjx-container") return;
      if (tagOf(node) === "img") {
        if (!WIKI_INTEGRALS.has(node.getAttribute("alt"))) throw new Error("other image");
        pieces.push(node.getAttribute("alt"));
        return;
      }
      if (tagOf(node) === "math") {
        const tex = cleanWikiTex(extractStandaloneMathML(node)?.tex || "").replace(/^\\(?:scriptstyle|textstyle)\s*/, "");
        if (!tex) throw new Error("piece without TeX");
        const shifted = node.closest('span[style*="top:"]');
        pieces.push(shifted && !/^[_^]/.test(tex) ? `_{${tex}}` : tex);
        return;
      }
      Array.from(node.childNodes || []).forEach(walk);
    };
    try {
      Array.from(box.childNodes || []).forEach(walk);
    } catch {
      return null;
    }
    const tex = pieces.reduce((out, p) => (/^[_^]/.test(p) ? out + p : out ? `${out} ${p}` : p), "");
    return { tex, displayMode: Boolean(box.closest?.("dd")) };
  }

  function extractKatex(rootEl) {
    const tex = readTexAnnotation(rootEl);
    if (!tex) return null;
    const mathEl = rootEl.querySelector("math");
    const displayMode =
      rootEl.classList.contains("katex-display") ||
      Boolean(rootEl.closest(".katex-display")) ||
      mathEl?.getAttribute("display") === "block";
    return { tex, displayMode };
  }

  function extractMathJaxV3(rootEl) {
    const isDisplayAttr =
      rootEl.getAttribute("display") === "block" ||
      rootEl.getAttribute("display") === "true";

    const stampedTex = rootEl.getAttribute("data-cm-tex");
    if (stampedTex && stampedTex.trim()) {
      const stampedDisplay = rootEl.getAttribute("data-cm-display");
      const displayMode = stampedDisplay === "true" || isDisplayAttr;
      return { tex: stampedTex.trim(), displayMode };
    }

    const assistiveTex = readTexAnnotation(rootEl);
    if (assistiveTex) {
      const mathEl = rootEl.querySelector("math");
      const displayMode =
        isDisplayAttr || mathEl?.getAttribute("display") === "block";
      return { tex: assistiveTex, displayMode };
    }

    const attrTex =
      rootEl.getAttribute("data-latex") ||
      rootEl.getAttribute("data-tex") ||
      rootEl.querySelector("math[alttext]")?.getAttribute("alttext");
    if (attrTex && attrTex.trim()) {
      return {
        tex: attrTex.trim(),
        displayMode: isDisplayAttr,
      };
    }

    // Skip unscrolled MathJax lazy placeholder containers so the visible sibling <math> handles extraction once.
    // (A sibling hidden in .mwe-math-mathml-a11y isn't copied, so then the container must answer for it.)
    const prev = rootEl.previousElementSibling;
    if (
      rootEl.querySelector?.("mjx-lazy") &&
      !rootEl.querySelector?.("svg, mjx-math") &&
      !rootEl.getAttribute("data-cm-tex") &&
      !prev?.classList?.contains("mwe-math-mathml-a11y")
    ) {
      return null;
    }

    // Fallback for Wikipedia 2026 MathJax SVG: hidden sibling <span><math>...</math></span> right before <mjx-container>
    if (prev && (prev.tagName?.toLowerCase() === "math" || prev.querySelector?.("math, .mwe-math-element"))) {
      const mw = readDataMwMath(prev);
      if (mw) {
        return {
          tex: mw.tex,
          displayMode: isDisplayAttr || mw.displayMode,
        };
      }
      const siblingRaw =
        readTexAnnotation(prev) ||
        prev.querySelector?.("math[alttext]")?.getAttribute("alttext") ||
        prev.getAttribute?.("alttext") ||
        "";
      const cleaned = cleanWikiTex(siblingRaw);
      if (cleaned) {
        return {
          tex: cleaned,
          displayMode:
            isDisplayAttr ||
            Boolean(prev.querySelector?.('math[display="block"]')) ||
            prev.getAttribute?.("display") === "block",
        };
      }
    }

    // MathJax pages written in MathML: rebuild the TeX from the copy MathJax keeps for screen readers.
    const assistive = rootEl.querySelector?.("mjx-assistive-mml")?.querySelector("math");
    const rebuilt = assistive && mathmlToLatex(assistive);
    if (rebuilt) return { tex: rebuilt, displayMode: isDisplayAttr || assistive.getAttribute("display") === "block" };

    return null;
  }

  function findMathJaxV2Script(rootEl) {
    const frameId = rootEl.id;
    if (frameId && frameId.endsWith("-Frame")) {
      const scriptId = frameId.slice(0, -"-Frame".length);
      const byId = rootEl.ownerDocument?.getElementById(scriptId);
      if (byId && byId.tagName?.toLowerCase() === "script") return byId;
    }

    // Child inside .MathJax_Display / .MJXc-display
    const nested = rootEl.querySelector('script[type*="math/tex"]');
    if (nested) return nested;

    // Scan forward across following siblings, skipping non-math elements (e.g. .MathJax_Preview)
    // and stopping immediately if we hit the next rendered MathJax equation.
    let sib = rootEl.nextElementSibling;
    while (sib) {
      const tag = sib.tagName?.toLowerCase();
      const type = sib.type || sib.getAttribute?.("type") || "";
      if (tag === "script" && type.includes("math/tex")) {
        return sib;
      }
      if (
        sib.classList?.contains("MathJax") ||
        sib.classList?.contains("mjx-chtml") ||
        sib.classList?.contains("MathJax_Display") ||
        sib.classList?.contains("MJXc-display")
      ) {
        break;
      }
      sib = sib.nextElementSibling;
    }
    return null;
  }

  function extractMathJaxV2(rootEl) {
    const stampedTex =
      rootEl.getAttribute("data-cm-tex") ||
      rootEl.querySelector("[data-cm-tex]")?.getAttribute("data-cm-tex");
    if (stampedTex && stampedTex.trim()) {
      const stampedDisplay =
        rootEl.getAttribute("data-cm-display") ||
        rootEl.querySelector("[data-cm-display]")?.getAttribute("data-cm-display");
      const displayMode =
        stampedDisplay === "true" ||
        rootEl.classList.contains("MathJax_Display") ||
        rootEl.classList.contains("MJXc-display");
      return { tex: stampedTex.trim(), displayMode };
    }

    const scriptEl = findMathJaxV2Script(rootEl);
    if (scriptEl && scriptEl.textContent?.trim()) {
      const displayMode =
        Boolean(scriptEl.type?.includes("mode=display")) ||
        rootEl.classList.contains("MathJax_Display") ||
        rootEl.classList.contains("MJXc-display");
      return { tex: scriptEl.textContent.trim(), displayMode };
    }

    return extractMathJaxV3(rootEl);
  }

  function extractWikiMath(rootEl) {
    const mw = readDataMwMath(rootEl);
    if (mw) return mw;

    const annotationTex = readTexAnnotation(rootEl);
    const imgEl =
      rootEl.tagName?.toLowerCase() === "img"
        ? rootEl
        : rootEl.querySelector(WIKI_IMAGE_SELECTOR) || rootEl.querySelector("img");

    const rawTex = annotationTex || imgEl?.getAttribute("alt") || "";
    const tex = cleanWikiTex(rawTex);
    if (!tex) return null;

    const displayMode = Boolean(
      imgEl?.classList?.contains("mwe-math-fallback-image-display") ||
        imgEl?.classList?.contains("mwe-math-fallback-image-block") ||
        rootEl.classList?.contains("mwe-math-fallback-image-display") ||
        rootEl.classList?.contains("mwe-math-fallback-image-block") ||
        rootEl.classList?.contains("mwe-math-element-block") ||
        rootEl.querySelector('math[display="block"]') ||
        (rootEl.closest && rootEl.closest("dl > dd") && !rootEl.previousSibling?.textContent?.trim())
    );
    return { tex, displayMode };
  }

  // Wikipedia's {{math}} / {{mvar}} templates: HTML maths (<i>ε</i><sub>0</sub>) with no TeX source.
  const TEXHTML_SYMBOLS = {
    α: "\\alpha", β: "\\beta", γ: "\\gamma", δ: "\\delta", ε: "\\varepsilon", ϵ: "\\epsilon",
    ζ: "\\zeta", η: "\\eta", θ: "\\theta", ϑ: "\\vartheta", ι: "\\iota", κ: "\\kappa",
    λ: "\\lambda", μ: "\\mu", ν: "\\nu", ξ: "\\xi", ο: "o", π: "\\pi", ρ: "\\rho", ϱ: "\\varrho",
    σ: "\\sigma", ς: "\\varsigma", τ: "\\tau", υ: "\\upsilon", φ: "\\varphi", ϕ: "\\phi",
    χ: "\\chi", ψ: "\\psi", ω: "\\omega",
    Γ: "\\Gamma", Δ: "\\Delta", Θ: "\\Theta", Λ: "\\Lambda", Ξ: "\\Xi", Π: "\\Pi", Σ: "\\Sigma",
    Υ: "\\Upsilon", Φ: "\\Phi", Ψ: "\\Psi", Ω: "\\Omega",
    "−": "-", "–": "-", "×": "\\times", "⋅": "\\cdot", "·": "\\cdot", "∗": "*", "÷": "\\div",
    "±": "\\pm", "∓": "\\mp", "⁄": "/", "∕": "/",
    "≤": "\\le", "≥": "\\ge", "≠": "\\neq", "≈": "\\approx", "≡": "\\equiv", "∼": "\\sim",
    "≃": "\\simeq", "≅": "\\cong", "∝": "\\propto", "≪": "\\ll", "≫": "\\gg",
    "∈": "\\in", "∉": "\\notin", "∋": "\\ni", "⊂": "\\subset", "⊆": "\\subseteq",
    "⊃": "\\supset", "⊇": "\\supseteq", "∪": "\\cup", "∩": "\\cap", "∅": "\\emptyset",
    "∖": "\\setminus", "∀": "\\forall", "∃": "\\exists", "¬": "\\neg", "∧": "\\land", "∨": "\\lor",
    "→": "\\to", "←": "\\leftarrow", "↦": "\\mapsto", "⇒": "\\Rightarrow", "⇔": "\\Leftrightarrow",
    "↔": "\\leftrightarrow",
    "∇": "\\nabla", "∂": "\\partial", "∞": "\\infty", "∑": "\\sum", "∏": "\\prod", "∫": "\\int",
    "∮": "\\oint", "√": "\\surd", "∘": "\\circ", "⊗": "\\otimes", "⊕": "\\oplus", "†": "\\dagger",
    "⊥": "\\perp", "∥": "\\parallel", "∣": "\\mid", "‖": "\\|", "∠": "\\angle", "°": "^\\circ",
    "⌊": "\\lfloor", "⌋": "\\rfloor", "⌈": "\\lceil", "⌉": "\\rceil", "◻": "\\Box", "□": "\\Box",
    ƒ: "f", "′": "'", "″": "''", "‴": "'''", "⟨": "\\langle", "⟩": "\\rangle", "…": "\\ldots", "⋯": "\\cdots",
    ℏ: "\\hbar", ℓ: "\\ell", ℵ: "\\aleph", "ℂ": "\\mathbb{C}", "ℝ": "\\mathbb{R}", "ℕ": "\\mathbb{N}",
    "ℤ": "\\mathbb{Z}", "ℚ": "\\mathbb{Q}",
    "{": "\\{", "}": "\\}", "%": "\\%", "#": "\\#", "&": "\\&", "$": "\\$", _: "\\_", "\\": "\\backslash",
    "~": "\\sim", "^": "\\hat{}",
  };
  const TEXHTML_OPERATORS = new Set([
    "sin", "cos", "tan", "cot", "sec", "csc", "sinh", "cosh", "tanh", "arcsin", "arccos", "arctan",
    "log", "ln", "lg", "exp", "det", "dim", "ker", "deg", "gcd", "lim", "max", "min", "sup", "inf",
    "arg", "Pr",
  ]);
  const TEXHTML_ACCENTS = {
    "\u0302": "\\hat", "\u0303": "\\tilde", "\u0304": "\\bar", "\u0305": "\\bar",
    "\u0307": "\\dot", "\u0308": "\\ddot", "\u20d7": "\\vec",
  };
  // Marks the end of a \command; becomes a space only where a letter follows.
  const CMD_END = "\u0001";
  const TEXHTML_SPACE = /[\s\u00a0\u2009\u200a\u200b\u200d\u202f\u2060]/;
  const TEXHTML_SKIP_TAGS = new Set(["style", "link", "script"]);

  // Returns TeX, or throws on anything it can't map so the span stays plain text instead of half-converted.
  function texHtmlToTex(node, italic) {
    if (node.nodeType === 3) {
      let out = "";
      // Lone upright letters are almost always variables missing their '' italics, so they stay bare.
      const letters = (word) =>
        italic || word.length < 2
          ? word
          : TEXHTML_OPERATORS.has(word) ? `\\${word}${CMD_END}`
          : word === "Re" || word === "Im" ? `\\operatorname{${word}}` : `\\mathrm{${word}}`;
      // Split ŷ into y + U+0302 so accents are handled in one place (but leave ≠ alone).
      const text = (node.textContent || "").replace(/[À-ɏ]/g, (c) => c.normalize("NFD"));
      for (let i = 0; i < text.length; ) {
        const ch = text[i];
        if (/[A-Za-z]/.test(ch)) {
          const word = text.slice(i).match(/^[A-Za-z]+/)[0];
          i += word.length;
          const accent = TEXHTML_ACCENTS[text[i]];
          if (accent) {
            i++;
            out += `${letters(word.slice(0, -1))}${accent}{${letters(word.slice(-1)).trim()}}`;
          } else out += letters(word);
          continue;
        }
        i++;
        if (TEXHTML_SPACE.test(ch)) out += " ";
        else if (TEXHTML_SYMBOLS[ch]) out += TEXHTML_SYMBOLS[ch] + (/[a-z]$/i.test(TEXHTML_SYMBOLS[ch]) ? CMD_END : "");
        else if (/[0-9+=()[\],.;:/<>|!?'*@"-]/.test(ch)) out += ch;
        else throw new Error(`texhtml: unmapped ${ch}`);
      }
      return out;
    }
    if (node.nodeType !== 1) return "";

    const tag = tagOf(node);
    const cls = node.classList;
    if (TEXHTML_SKIP_TAGS.has(tag) || cls?.contains("sr-only") || cls?.contains("error")) return "";
    if (isWikiMath(node)) {
      const nested = tag === "math" ? extractStandaloneMathML(node) : extractWikiMath(node);
      if (!nested) throw new Error("texhtml: nested math without TeX");
      return `{${cleanWikiTex(nested.tex)}}`;
    }
    const inner = (it = italic) =>
      Array.from(node.childNodes || [], (c) => texHtmlToTex(c, it)).join("");

    if (tag === "i" || tag === "em" || tag === "var") return inner(true);
    if (tag === "b" || tag === "strong") {
      // \mathbf is already upright, so letters go in bare; Greek needs \boldsymbol.
      const body = inner(true).trim();
      return body.includes("\\") ? `\\boldsymbol{${body}}` : `\\mathbf{${body}}`;
    }
    if (tag === "sub" || tag === "sup") {
      const body = inner().trim();
      return `${tag === "sub" ? "_" : "^"}${body.length === 1 ? body : `{${body}}`}`;
    }
    if (tag === "br") return " ";
    if (cls?.contains("sfrac")) {
      const num = node.querySelector(".num");
      const den = node.querySelector(".den");
      if (!num || !den) throw new Error("texhtml: unknown sfrac layout");
      return `\\frac{${texHtmlToTex(num, italic).trim()}}{${texHtmlToTex(den, italic).trim()}}`;
    }
    // MathJax's rendering of a nested equation; its TeX comes from the hidden <math> beside it.
    if (tag === "mjx-container") {
      if (node.previousElementSibling?.querySelector?.("math")) return "";
      const rendered = extractMathJaxV3(node);
      if (!rendered) throw new Error("texhtml: unreadable MathJax");
      return `{${rendered.tex}}`;
    }
    if (tag === "span" || tag === "a") return inner();
    throw new Error(`texhtml: unmapped <${tag}>`);
  }

  // Set by content.js from the "Wikipedia text-style maths" setting.
  const options = { wikiInlineSymbols: true };

  function extractTexHtml(rootEl) {
    if (!options.wikiInlineSymbols || !rootEl.classList?.contains("texhtml")) return null;
    try {
      const tex = texHtmlToTex(rootEl, rootEl.classList.contains("mvar"))
        .replace(/\u0001(?=[A-Za-z])/g, " ")
        .replace(/\u0001/g, "")
        .replace(/\s+/g, " ")
        .replace(/ (?=[_^}])/g, "")
        .trim();
      return tex ? { tex, displayMode: false } : null;
    } catch {
      return null;
    }
  }

  // ---- MathML to LaTeX, for <math> with no TeX in it (no annotation, alttext or data-mw) ----
  // shortcut: presentation MathML only, as renderers and publishers emit it. Unknown characters pass
  // through as Unicode, so a rare symbol may need a touch-up; content MathML isn't handled.

  const MATHML_VARIANTS = {
    bold: "\\mathbf", "bold-italic": "\\boldsymbol", "double-struck": "\\mathbb", script: "\\mathcal",
    "bold-script": "\\mathcal", fraktur: "\\mathfrak", "bold-fraktur": "\\mathfrak", "sans-serif": "\\mathsf",
    "bold-sans-serif": "\\mathsf", "sans-serif-italic": "\\mathsf", "sans-serif-bold-italic": "\\mathsf",
    monospace: "\\mathtt", normal: "\\mathrm",
  };
  // Unicode's maths letters (𝐄, 𝔉 …): where each 52-letter A–Z a–z run starts.
  const MATH_ALNUM_RUNS = [
    [0x1d400, "bold"], [0x1d434, "italic"], [0x1d468, "bold-italic"], [0x1d49c, "script"],
    [0x1d4d0, "bold-script"], [0x1d504, "fraktur"], [0x1d538, "double-struck"], [0x1d56c, "bold-fraktur"],
    [0x1d5a0, "sans-serif"], [0x1d5d4, "bold-sans-serif"], [0x1d608, "sans-serif-italic"],
    [0x1d63c, "sans-serif-bold-italic"], [0x1d670, "monospace"],
  ];
  const MATH_DIGIT_RUNS = ["bold", "double-struck", "sans-serif", "bold-sans-serif", "monospace"]; // from U+1D7CE
  // Letters that sit in older Unicode blocks, leaving holes in the runs above.
  const MATH_ALNUM_HOLES = {
    ℎ: ["italic", "h"], ℬ: ["script", "B"], ℰ: ["script", "E"], ℱ: ["script", "F"], ℋ: ["script", "H"],
    ℐ: ["script", "I"], ℒ: ["script", "L"], ℳ: ["script", "M"], ℛ: ["script", "R"], ℭ: ["fraktur", "C"],
    ℌ: ["fraktur", "H"], ℑ: ["fraktur", "I"], ℜ: ["fraktur", "R"], ℨ: ["fraktur", "Z"], ℂ: ["double-struck", "C"],
    ℍ: ["double-struck", "H"], ℕ: ["double-struck", "N"], ℙ: ["double-struck", "P"], ℚ: ["double-struck", "Q"],
    ℝ: ["double-struck", "R"], ℤ: ["double-struck", "Z"],
  };
  const MATHML_SYMBOLS = {
    ...TEXHTML_SYMBOLS,
    "∬": "\\iint", "∭": "\\iiint", "∯": "\\oiint", "⋃": "\\bigcup", "⋂": "\\bigcap", "⨁": "\\bigoplus",
    "⨂": "\\bigotimes", "⋀": "\\bigwedge", "⋁": "\\bigvee", "∐": "\\coprod", "⇐": "\\Leftarrow",
    "↑": "\\uparrow", "↓": "\\downarrow", "⟶": "\\longrightarrow", "⟵": "\\longleftarrow", "⟹": "\\implies",
    "⟸": "\\impliedby", "⟺": "\\iff", "⇌": "\\rightleftharpoons", "≺": "\\prec", "≻": "\\succ", "⪯": "\\preceq",
    "⪰": "\\succeq", "⊊": "\\subsetneq", "⊋": "\\supsetneq", "∤": "\\nmid", "≔": ":=", "⊢": "\\vdash",
    "⊨": "\\models", "⊤": "\\top", "∎": "\\blacksquare", "⋮": "\\vdots", "⋱": "\\ddots", "ϰ": "\\varkappa",
    "ϖ": "\\varpi", "ı": "\\imath", "ȷ": "\\jmath", "∁": "\\complement", "⊙": "\\odot", "⊖": "\\ominus",
    "≲": "\\lesssim", "≳": "\\gtrsim", "≐": "\\doteq", "≜": "\\triangleq", "⋆": "\\star", "∙": "\\bullet",
    "∡": "\\measuredangle", "△": "\\triangle", "⌣": "\\smile", "⌢": "\\frown", "^": "\\wedge",
    "*": "*", "~": "\\sim", "′": "'", "∗": "\\ast",
  };
  const MATHML_INVISIBLE = /[\u2061-\u2064\u200b]/; // function application, invisible times etc.
  const MATHML_BIG_OPS = new Set([
    "\\sum", "\\prod", "\\coprod", "\\bigcup", "\\bigcap", "\\bigoplus", "\\bigotimes", "\\bigwedge",
    "\\bigvee", "\\lim", "\\max", "\\min", "\\sup", "\\inf", "\\limsup", "\\liminf", "\\det", "\\gcd",
    "\\int", "\\iint", "\\iiint", "\\oint", "\\oiint",
  ]);
  const MATHML_OVER_ACCENTS = {
    "^": "\\hat", "ˆ": "\\hat", "\u0302": "\\hat", "~": "\\tilde", "˜": "\\tilde", "\u0303": "\\tilde",
    "¯": "\\bar", "\u0304": "\\bar", "\u0305": "\\bar", "‾": "\\overline", "→": "\\vec", "\u20d7": "\\vec",
    "˙": "\\dot", "\u0307": "\\dot", ".": "\\dot", "¨": "\\ddot", "\u0308": "\\ddot", "ˇ": "\\check",
    "˘": "\\breve", "´": "\\acute", "`": "\\grave", "⏞": "\\overbrace", "←": "\\overleftarrow",
    "↔": "\\overleftrightarrow",
  };
  const MATHML_WIDE_ACCENTS = { "\\bar": "\\overline", "\\vec": "\\overrightarrow", "\\hat": "\\widehat", "\\tilde": "\\widetilde" };
  const MATHML_UNDER_ACCENTS = { _: "\\underline", "‾": "\\underline", "¯": "\\underline", "⏟": "\\underbrace" };
  const MATHML_MATRIX_FENCES = { "(": "pmatrix", "[": "bmatrix", "{": "Bmatrix", "|": "vmatrix", "‖": "Vmatrix", "∥": "Vmatrix" };
  const MATHML_SPACED_OPS = new RegExp(
    "^(?:[=<>+-]|:=|\\\\(?:times|cdot|div|pm|mp|le|ge|neq|approx|equiv|sim|simeq|cong|propto|ll|gg|in|notin|ni|" +
      "subset|subseteq|supset|supseteq|subsetneq|cup|cap|setminus|land|lor|to|leftarrow|mapsto|Rightarrow|" +
      "Leftarrow|Leftrightarrow|leftrightarrow|implies|impliedby|iff|longrightarrow|circ|otimes|oplus|odot|perp|" +
      "parallel|prec|succ|preceq|succeq|vdash|models|ast|lesssim|gtrsim|doteq|triangleq|rightleftharpoons)" +
      CMD_END + "?)$"
  );
  const MATHML_SPACE_WORDS = {
    veryverythinmathspace: 1 / 18, verythinmathspace: 2 / 18, thinmathspace: 3 / 18, mediummathspace: 4 / 18,
    thickmathspace: 5 / 18, verythickmathspace: 6 / 18, veryverythickmathspace: 7 / 18,
  };

  function splitMathAlnum(ch) {
    if (MATH_ALNUM_HOLES[ch]) return MATH_ALNUM_HOLES[ch];
    const cp = ch.codePointAt(0);
    if (cp >= 0x1d7ce && cp <= 0x1d7ff) {
      return [MATH_DIGIT_RUNS[Math.floor((cp - 0x1d7ce) / 10)], String((cp - 0x1d7ce) % 10)];
    }
    for (const [start, variant] of MATH_ALNUM_RUNS) {
      if (cp >= start && cp < start + 52) {
        const i = cp - start;
        return [variant, String.fromCharCode(i < 26 ? 65 + i : 97 + i - 26)];
      }
    }
    return null;
  }

  const styledTex = (variant, text) => (MATHML_VARIANTS[variant] ? `${MATHML_VARIANTS[variant]}{${text}}` : text);

  function mathmlChars(text) {
    let out = "";
    for (const ch of text) {
      const alnum = splitMathAlnum(ch);
      if (alnum) out += styledTex(alnum[0], alnum[1]);
      else if (MATHML_INVISIBLE.test(ch)) continue;
      else if (TEXHTML_SPACE.test(ch)) out += " ";
      else if (MATHML_SYMBOLS[ch]) out += MATHML_SYMBOLS[ch] + (/\\[a-z]+$/i.test(MATHML_SYMBOLS[ch]) ? CMD_END : "");
      else out += ch;
    }
    return out;
  }

  const MATHML_WORD_OPERATORS = new Set([...TEXHTML_OPERATORS, "limsup", "liminf", "sgn"]);
  function mathmlWord(word) {
    if (MATHML_WORD_OPERATORS.has(word) && word !== "sgn") return `\\${word}${CMD_END}`;
    return `\\operatorname{${word}}`;
  }

  function mathmlIdentifier(text, variant) {
    if (!text) return "";
    if (/^[A-Za-z]{2,}$/.test(text)) {
      if (!variant || variant === "normal") return MATHML_WORD_OPERATORS.has(text) || /^(?:Re|Im)$/.test(text) ? mathmlWord(text) : `\\mathrm{${text}}`;
      return variant === "italic" ? text : styledTex(variant, text);
    }
    const inner = mathmlChars(text);
    if (!variant || variant === "italic") return inner;
    if (/^[A-Za-z0-9]+$/.test(text)) return styledTex(variant, text);
    return variant.startsWith("bold") ? `\\boldsymbol{${inner}}` : inner; // bold Greek and symbols
  }

  function escapeTexText(text) {
    return text.replace(/[\\{}$&#%_^~]/g, (c) =>
      c === "\\" ? "\\textbackslash{}" : c === "^" ? "\\textasciicircum{}" : c === "~" ? "\\textasciitilde{}" : `\\${c}`
    );
  }

  function mathmlLength(value) {
    const v = String(value || "").trim();
    if (MATHML_SPACE_WORDS[v]) return MATHML_SPACE_WORDS[v];
    const m = v.match(/^(-?[\d.]+)\s*(em|ex|px|pt|mu)?$/);
    if (!m) return 0;
    const n = parseFloat(m[1]);
    return { ex: n * 0.43, px: n / 16, pt: n / 10, mu: n / 18 }[m[2]] ?? n;
  }

  // One token (x, \alpha, \mathbf{E}, {…}) can take a script as it is; anything longer needs braces.
  const isSingleTexToken = (t) =>
    new RegExp(
      "^(?:[^\\\\{}\\s^_]|\\\\[A-Za-z]+" + CMD_END + "?|\\\\[^A-Za-z]|\\\\[A-Za-z]+\\{[^{}]*\\}|\\{[^{}]*\\})$",
      "u"
    ).test(t);
  const texBase = (t) => (!t ? "{}" : isSingleTexToken(t) ? t : `{${t}}`);
  const texScript = (t) => (/^[A-Za-z0-9]$/.test(t) ? t : `{${t}}`);

  function mathmlTable(table, env) {
    const rows = Array.from(table.children || [])
      .filter((r) => /^m(?:labeled)?tr$/.test(tagOf(r)))
      .map((r) => {
        const cells = Array.from(r.children || []).filter((c) => tagOf(c) === "mtd");
        return (tagOf(r) === "mlabeledtr" ? cells.slice(1) : cells).map((c) => mathmlToTex(c).trim()).join(" & ");
      });
    if (!env) env = /^right left( right left)*$/.test((table.getAttribute("columnalign") || "").trim()) ? "aligned" : "matrix";
    return `\\begin{${env}} ${rows.join(" \\\\ ")} \\end{${env}}`;
  }

  // Looks through wrappers with a single child (MathJax puts matrices inside <mstyle>).
  function unwrapMathml(el) {
    while (el && /^(?:mrow|mstyle|mpadded)$/.test(tagOf(el)) && el.children?.length === 1) el = el.children[0];
    return el;
  }
  const isTallMathml = (el) =>
    /^(?:mfrac|mtable|munderover|msubsup)$/.test(tagOf(el)) || Array.from(el.children || []).some(isTallMathml);
  const OPEN_FENCES = new Set(["(", "[", "{", "|", "‖", "⟨", "⌊", "⌈"]);
  const CLOSE_FENCES = new Set([")", "]", "}", "|", "‖", "⟩", "⌋", "⌉"]);
  const fenceTex = (c) => (c ? mathmlChars(c) : ".");

  function mathmlRow(kids, parent) {
    const fence = (k) => (k && tagOf(k) === "mo" ? (k.textContent || "").trim() : null);
    const [first, , third] = kids;
    const second = unwrapMathml(kids[1]);
    if (kids.length === 3 && tagOf(second) === "mtable" && MATHML_MATRIX_FENCES[fence(first)] && fence(third) !== null) {
      return mathmlTable(second, MATHML_MATRIX_FENCES[fence(first)]);
    }
    if (fence(first) === "{" && tagOf(second) === "mtable" && (kids.length === 2 || (kids.length === 3 && !fence(third)))) {
      return mathmlTable(second, "cases");
    }
    if (kids.length === 3 && fence(first) === "(" && fence(third) === ")" && tagOf(second) === "mfrac" &&
        /^0(?:\.0*)?[a-z]*$/.test(second.getAttribute("linethickness") || "")) {
      return `\\binom{${mathmlToTex(second.children[0])}}{${mathmlToTex(second.children[1])}}`;
    }
    // Brackets that grow with what they hold: \left( … \right). MathJax marks TeX's own \left…\right
    // rows as INNER; otherwise only when the brackets wrap something tall (a fraction, matrix, sum).
    const last = kids[kids.length - 1];
    if (kids.length > 2 && OPEN_FENCES.has(fence(first)) && CLOSE_FENCES.has(fence(last)) &&
        first.getAttribute("stretchy") !== "false" && last.getAttribute("stretchy") !== "false" &&
        (parent?.getAttribute?.("data-mjx-texclass") === "INNER" || kids.slice(1, -1).some(isTallMathml))) {
      return `\\left${fenceTex(fence(first))} ${mathmlRow(kids.slice(1, -1))} \\right${fenceTex(fence(last))}`;
    }
    let out = "";
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      // MathJax splits \mathrm{id} into one upright <mi> per letter; join them back up.
      if (tagOf(k) === "mi" && k.getAttribute("mathvariant") === "normal" && /^[A-Za-z]$/.test(k.textContent.trim())) {
        let word = "";
        while (i < kids.length && tagOf(kids[i]) === "mi" && kids[i].getAttribute("mathvariant") === "normal" && /^[A-Za-z]$/.test(kids[i].textContent.trim())) {
          word += kids[i].textContent.trim();
          i++;
        }
        i--;
        out += `\\mathrm{${word}}`;
        continue;
      }
      // A multi-letter name followed by "function application" is a function: \operatorname{erf}.
      if (tagOf(k) === "mi" && /^[A-Za-z]{2,}$/.test(k.textContent.trim()) && !k.getAttribute("mathvariant") &&
          /^\u2061$/.test(kids[i + 1]?.textContent || "")) {
        out += mathmlWord(k.textContent.trim());
        continue;
      }
      const piece = mathmlToTex(k);
      // Space binary operators and relations, but not a sign after an opening bracket or another operator.
      const prev = kids[i - 1];
      const afterOperand = prev && !(tagOf(prev) === "mo" && !CLOSE_FENCES.has(fence(prev)));
      out += tagOf(k) === "mo" && afterOperand && MATHML_SPACED_OPS.test(piece) ? ` ${piece} ` : piece;
    }
    return out;
  }

  function mathmlToTex(node) {
    if (!node) return "";
    if (node.nodeType === 3) return mathmlChars((node.textContent || "").trim());
    if (node.nodeType !== 1) return "";
    const tag = tagOf(node);
    const kids = Array.from(node.children || []);
    const conv = (n) => mathmlToTex(n);
    const text = (n = node) => (n?.textContent || "").trim();

    switch (tag) {
      case "annotation": case "annotation-xml": case "none": case "mprescripts": case "merror":
        return "";
      case "semantics": case "maction":
        return conv(kids.find((k) => !tagOf(k).startsWith("annotation")));
      case "mi":
        return mathmlIdentifier(text(), node.getAttribute("mathvariant"));
      case "mn":
        return mathmlChars(text());
      case "mo":
        return /^[A-Za-z]{2,}$/.test(text()) ? mathmlWord(text()) : mathmlChars(text());
      case "mtext": case "ms": {
        const t = text();
        if (!t) return node.textContent ? "~" : ""; // an explicit space, as in TeX's "\ "
        // Symbols written as text (OpenStax's Φ, −, /, °) are maths: \Phi, -, ^\circ. \text{Φ} or
        // \text{−} would break in pdfLaTeX.
        if (Array.from(t).every((c) => MATHML_SYMBOLS[c] || /[-+/=<>()[\],.;:|!']/.test(c))) return mathmlChars(t);
        return `\\text{${escapeTexText(tag === "ms" ? `"${t}"` : t)}}`;
      }
      case "mspace": {
        if (node.getAttribute("linebreak") === "newline") return " \\\\ ";
        const w = mathmlLength(node.getAttribute("width"));
        return w <= 0.05 ? "" : w < 0.2 ? "\\," : w < 0.25 ? "\\:" : w < 0.5 ? "\\;" : w < 1.5 ? `\\quad${CMD_END}` : `\\qquad${CMD_END}`;
      }
      case "msub": case "msup": case "msubsup": {
        const base = texBase(conv(kids[0]));
        const sub = tag === "msup" ? "" : conv(kids[1]);
        const sup = tag === "msub" ? "" : conv(kids[tag === "msup" ? 1 : 2]);
        return base + (sub ? `_${texScript(sub)}` : "") + (!sup ? "" : /^'+$/.test(sup) ? sup : `^${texScript(sup)}`);
      }
      case "mfrac": {
        const num = conv(kids[0]);
        const den = conv(kids[1]);
        if (node.getAttribute("bevelled") === "true") return `${texBase(num)}/${texBase(den)}`;
        if (/^0(?:\.0*)?[a-z]*$/.test(node.getAttribute("linethickness") || "")) return `\\genfrac{}{}{0pt}{}{${num}}{${den}}`;
        return `\\frac{${num}}{${den}}`;
      }
      case "msqrt":
        return `\\sqrt{${mathmlRow(kids)}}`;
      case "mroot":
        return `\\sqrt[${conv(kids[1])}]{${conv(kids[0])}}`;
      case "mover": case "munder": case "munderover": {
        const base = conv(kids[0]);
        const underEl = tag === "mover" ? null : kids[1];
        const overEl = tag === "munder" ? null : kids[tag === "mover" ? 1 : 2];
        if (MATHML_BIG_OPS.has(base.replace(CMD_END, "")) || /^\\(?:underbrace|overbrace|operatorname)\{/.test(base)) {
          return base + (underEl ? `_{${conv(underEl)}}` : "") + (overEl ? `^{${conv(overEl)}}` : "");
        }
        let out = base;
        if (underEl) {
          const accent = MATHML_UNDER_ACCENTS[text(underEl)];
          out = accent ? `${accent}{${out}}` : `\\underset{${conv(underEl)}}{${out}}`;
        }
        if (overEl) {
          let accent = MATHML_OVER_ACCENTS[text(overEl)];
          // A stretchy accent (MathJax's \widehat) or one over several symbols is the wide kind.
          if (accent && (!isSingleTexToken(base) || overEl.getAttribute("stretchy") === "true")) accent = MATHML_WIDE_ACCENTS[accent] || accent;
          out = accent ? `${accent}{${out}}` : `\\overset{${conv(overEl)}}{${out}}`;
        }
        return out;
      }
      case "mtable":
        return mathmlTable(node);
      case "menclose": {
        const inner = mathmlRow(kids);
        const notation = node.getAttribute("notation") || "";
        if (/box|circle/.test(notation)) return `\\boxed{${inner}}`;
        if (/strike/.test(notation)) return `\\cancel{${inner}}`;
        return inner;
      }
      case "mphantom":
        return `\\phantom{${mathmlRow(kids)}}`;
      case "mfenced": {
        const seps = Array.from((node.getAttribute("separators") ?? ",").replace(/\s/g, ""));
        const body = kids.map((k, i) => (i ? `${seps[Math.min(i - 1, seps.length - 1)] || ""} ` : "") + conv(k)).join("");
        return `\\left${fenceTex(node.getAttribute("open") ?? "(")} ${body} \\right${fenceTex(node.getAttribute("close") ?? ")")}`;
      }
      case "mmultiscripts": {
        const split = kids.findIndex((k) => tagOf(k) === "mprescripts");
        const scripts = (list) => {
          let s = "";
          for (let i = 0; i < list.length; i += 2) {
            const sub = conv(list[i]);
            const sup = conv(list[i + 1]);
            if (sub) s += `_${texScript(sub)}`;
            if (sup) s += `^${texScript(sup)}`;
          }
          return s;
        };
        const pre = split < 0 ? "" : scripts(kids.slice(split + 1));
        return (pre ? `{}${pre}` : "") + texBase(conv(kids[0])) + scripts(kids.slice(1, split < 0 ? undefined : split));
      }
      default: // math, mrow, mstyle, mpadded, mtd and anything unknown
        return mathmlRow(kids, node);
    }
  }

  /** LaTeX rebuilt from a <math> element's presentation MathML, or null. */
  function mathmlToLatex(mathEl) {
    try {
      const tex = mathmlToTex(mathEl)
        .replace(new RegExp(CMD_END + "(?=[A-Za-z])", "g"), " ")
        .split(CMD_END).join("")
        .replace(/\s+/g, " ")
        .replace(/([{([]) /g, "$1")
        .replace(/ (?=[}_^)\]])/g, "")
        // \mathbf{A}\mathbf{B} → \mathbf{AB}
        .replace(/\\(math(?:bf|rm|bb|cal|sf|tt|frak))\{([^{}]*)\}(?:\\\1\{[^{}]*\})+/g, (run, cmd) =>
          `\\${cmd}{${run.match(/\{([^{}]*)\}/g).map((g) => g.slice(1, -1)).join("")}}`)
        .trim();
      return tex || null;
    } catch {
      return null;
    }
  }

  function extractStandaloneMathML(rootEl) {
    const mw = readDataMwMath(rootEl);
    if (mw) return mw;

    const tex =
      readTexAnnotation(rootEl) || rootEl.getAttribute("alttext")?.trim() || mathmlToLatex(rootEl) || "";
    if (!tex) return null;
    return {
      tex,
      displayMode: rootEl.getAttribute("display") === "block",
    };
  }

  function extractDataAttributeMath(rootEl) {
    const raw =
      rootEl.getAttribute("data-latex") ??
      rootEl.getAttribute("data-tex") ??
      rootEl.getAttribute("data-math");
    const tex = raw ? raw.trim() : "";
    if (!tex || BOOLEAN_FLAG_VALUES.has(tex.toLowerCase())) return null;

    const displayAttr = (
      rootEl.getAttribute("data-display") ||
      rootEl.getAttribute("display") ||
      ""
    ).toLowerCase();
    const displayMode =
      displayAttr === "true" ||
      displayAttr === "block" ||
      displayAttr === "display" ||
      rootEl.classList?.contains("math-display") ||
      rootEl.getAttribute("data-math-block") === "true" ||
      Boolean(rootEl.querySelector?.(".katex-display"));

    return { tex, displayMode };
  }

  /**
   * Google Search / AI Overviews: equations are images inside `[data-xpm-copy-root]`. The root's
   * `data-xpm-latex` holds the full TeX; when absent, the image chunks hold it (joined with `\hphantom{}`).
   */
  function extractGoogleMath(rootEl) {
    let tex = rootEl.getAttribute("data-xpm-latex")?.trim() || "";
    if (!tex) {
      tex = Array.from(rootEl.querySelectorAll("[data-xpm-latex]"), (el) =>
        el.getAttribute("data-xpm-latex").replace(/\\hphantom\{\}/g, "")
      )
        .join("")
        .trim();
    }
    if (!tex) return null;

    // "block" is also used for lone variables inside sentences, so only treat it as display
    // maths when it's the only content in its block-level container.
    // Ctrl+C works on a detached copy of the selection, which has no layout, so tag names stand in.
    let displayMode = false;
    if (rootEl.getAttribute("data-xpm-math-type") === "block") {
      const isInline = (el) =>
        el.isConnected
          ? getComputedStyle(el).display.startsWith("inline")
          : INLINE_TAGS.has(el.tagName.toLowerCase());
      let box = rootEl.parentElement;
      while (box && isInline(box)) box = box.parentElement;
      // No block parent inside a copied fragment: compare against the whole fragment instead.
      const scope = box || rootEl.getRootNode?.();
      displayMode = !scope || scope.textContent.trim() === rootEl.textContent.trim();
    }
    return { tex, displayMode };
  }

  function extractLegacyImageMath(rootEl) {
    const src = rootEl.getAttribute("src") || "";
    let tex = rootEl.getAttribute("alt")?.trim() || "";

    if (!tex && src.includes("latex.codecogs.com")) {
      const qIndex = src.indexOf("?");
      if (qIndex !== -1) {
        try {
          tex = decodeURIComponent(src.slice(qIndex + 1).replace(/\+/g, " ")).trim();
          tex = tex.replace(/^\\(?:inline|dpi\{\d+\}|bg_[a-zA-Z0-9]+)\s*/g, "").trim();
        } catch {
          tex = "";
        }
      }
    }

    if (!tex && src.includes("latex.php")) {
      const match = src.match(/[?&]latex=([^&]+)/);
      if (match) {
        try {
          tex = decodeURIComponent(match[1].replace(/\+/g, " ")).trim();
        } catch {
          tex = "";
        }
      }
    }

    if (!tex) return null;
    const cleaned = cleanWikiTex(tex);
    const displayMode =
      rootEl.classList?.contains("display") ||
      tex.includes("\\displaystyle") ||
      src.includes("\\displaystyle");

    return { tex: cleaned || tex, displayMode };
  }

  function isMathJaxRoot(el) {
    if (!el || el.nodeType !== 1) return false;
    return tagOf(el) === "mjx-container" || hasAnyClass(el, MATHJAX2_CLASSES);
  }

  /**
   * Extracts `{ tex, displayMode }` from a math root element (or child node).
   * @param {Node} node
   * @returns {{ tex: string, displayMode: boolean, rootEl: Element } | null}
   */
  function extractMath(node) {
    const rootEl = findMathRoot(node);
    if (!rootEl) return null;

    const tag = tagOf(rootEl);
    let result = null;

    if (hasAnyClass(rootEl, KATEX_CLASSES)) {
      result = extractKatex(rootEl);
    } else if (tag === "mjx-container") {
      result = extractMathJaxV3(rootEl);
    } else if (hasAnyClass(rootEl, MATHJAX2_CLASSES)) {
      result = extractMathJaxV2(rootEl);
    } else if (isWikiMath(rootEl)) {
      result = extractWikiMath(rootEl);
    } else if (isLegacyImage(rootEl)) {
      result = extractLegacyImageMath(rootEl);
    } else if (rootEl.hasAttribute("data-xpm-copy-root")) {
      result = extractGoogleMath(rootEl);
    } else if (tag === "math") {
      result = extractStandaloneMathML(rootEl);
    } else if (rootEl.classList?.contains("texhtml")) {
      result = extractTexHtml(rootEl);
    } else if (rootEl.classList?.contains("nowrap")) {
      result = extractWikiIntegral(rootEl);
    } else if (
      rootEl.hasAttribute("data-latex") ||
      rootEl.hasAttribute("data-tex") ||
      rootEl.hasAttribute("data-math")
    ) {
      result = extractDataAttributeMath(rootEl);
    }

    if (!result || !result.tex) return null;
    // {{oiint}} on its own, with the rest written as the next <math>: "{\vphantom{\int}}_{∂Ω} E·dS = …".
    // The invisible integral only places the subscript, so put the real one back in its place.
    if (INTEGRAL_TAIL.test(result.tex)) {
      const lead = integralLeadBefore(rootEl);
      if (lead) {
        const tail = result.tex.replace(INTEGRAL_TAIL, "").replace(/^([_^])\{\s*\\(?:scriptstyle|textstyle)\s*/, "$1{");
        return { ...result, tex: lead + tail, rootEl, tookIntegral: true };
      }
    }
    return { ...result, rootEl };
  }

  const INTEGRAL_TAIL = /^\{?\s*\\vphantom\s*\{\\o?i+nt\}\s*\}?\s*(?=[_^])/;

  /** The integral sign of an image-only {{oiint}} just before el (hidden a11y copies skipped), or null. */
  function integralLeadBefore(el) {
    let prev = el.previousSibling;
    while (prev && ((prev.nodeType === 3 && !prev.textContent.trim()) || prev.classList?.contains("mwe-math-mathml-a11y"))) {
      prev = prev.previousSibling;
    }
    if (prev?.nodeType !== 1 || !prev.classList?.contains("nowrap")) return null;
    const tex = extractWikiIntegral(prev)?.tex;
    return WIKI_INTEGRALS.has(tex) ? tex : null;
  }

  /** True for an image-only {{oiint}} whose next equation takes it in, so it isn't copied twice. */
  function isIntegralLead(el) {
    if (!el.classList?.contains("nowrap") || !WIKI_INTEGRALS.has(extractWikiIntegral(el)?.tex)) return false;
    let next = el.nextSibling;
    while (next && ((next.nodeType === 3 && !next.textContent.trim()) || next.classList?.contains("mwe-math-mathml-a11y"))) {
      next = next.nextSibling;
    }
    return next?.nodeType === 1 && extractMath(next)?.tookIntegral === true;
  }

  /**
   * Checks whether the current Selection touches or contains any math element.
   * @param {Selection | null} selection
   * @returns {boolean}
   */
  function selectionContainsMath(selection) {
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      return false;
    }

    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      if (
        extractMath(range.startContainer) ||
        extractMath(range.endContainer) ||
        extractMath(range.commonAncestorContainer)
      ) {
        return true;
      }
      const ancestor = toElement(range.commonAncestorContainer);
      if (ancestor && typeof ancestor.querySelectorAll === "function") {
        const candidates = ancestor.querySelectorAll(MATH_ROOT_SELECTOR);
        for (const el of candidates) {
          if (
            typeof range.intersectsNode === "function" &&
            range.intersectsNode(el) &&
            extractMath(el)
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  CopyMath.extractors = {
    MATH_ROOT_SELECTOR,
    options,
    requestMainWorldSync,
    cleanWikiTex,
    findMathRoot,
    isMathJaxRoot,
    extractMath,
    mathmlToLatex,
    isIntegralLead,
    selectionContainsMath,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = CopyMath.extractors;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
