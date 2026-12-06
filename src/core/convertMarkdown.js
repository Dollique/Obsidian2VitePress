import path from "node:path";
import { findWikilinks, resolveWikiLink, parseWikiTarget } from "./links.js";
import { slash } from "../utils.js";

export function convertMarkdown(note, context) {
  const { index, config, backlinks, referencedAssets, assetMap } = context;
  let markdown = note.content;

  if (!referencedAssets || !assetMap) {
    throw new Error(
      `[convertMarkdown] Missing context: pass an object with ` +
        `referencedAssets (Set) and assetMap (Map) — bare contexts cause ` +
        `untracked asset copies.`,
    );
  }

  console.log(
    `[DEBUG convertMarkdown] Processing note: "${note.basename}" (route: ${note.route})`,
  );

  // 0. Convert custom {{name|text}} quote spans before wikilinks so links inside them are resolved
  markdown = convertQuoteSpans(markdown);

  // 1. Convert wikilinks globally across the note (and track assets if referencedAssets is provided)
  markdown = convertWikilinks(
    markdown,
    note,
    index,
    config,
    referencedAssets,
    assetMap,
  );

  // 2. Also check for standard Markdown images ![alt](path) if tracking assets
  if (referencedAssets) {
    const mdImageRegex = /!\[(.*?)\]\((?!https?:\/\/)([^)]+)\)/g;

    // Replace spaces in standard markdown image paths so VitePress can render them
    markdown = markdown.replace(mdImageRegex, (match, alt, targetPath) => {
      console.log(
        `[DEBUG convertMarkdown] Found standard MD image path: "${targetPath}"`,
      );
      referencedAssets.add(targetPath.toLowerCase());
      referencedAssets.add(path.basename(targetPath).toLowerCase());

      const encodedPath = encodeURI(targetPath);
      return `![${alt}](${encodedPath})`;
    });
  }

  // 3. Convert callouts (they now contain the correctly converted links)
  markdown = convertCallouts(markdown, config);

  if (config.backlinks?.enabled) {
    markdown = appendBacklinks(markdown, note, backlinks, config);
  }

  return markdown;
}

/** QUOTE SPANS **/

function convertQuoteSpans(markdown) {
  return markdown.replace(
    /\{\{([a-zA-Z0-9_-]+)\|([\s\S]*?)\}\}/g,
    (match, rawName, content) => {
      const isContinue = rawName.endsWith("-continue");
      const baseName = isContinue
        ? rawName.slice(0, -"-continue".length)
        : rawName;

      if (!baseName) {
        return match;
      }

      const safeBaseName = escapeHtml(baseName);
      const baseClass = isContinue ? "quote-continue" : "quote";

      return `<span class="${baseClass} quote-${safeBaseName}">${content}</span>`;
    },
  );
}

export function collectBacklinks(notes, index, config) {
  const backlinks = new Map();

  for (const sourceNote of notes) {
    for (const link of findWikilinks(sourceNote.content)) {
      if (link.isEmbed) continue;

      const resolved = resolveWikiLink(link, sourceNote, index, {
        ...config,
        brokenLinks:
          config.brokenLinks === "fail" ? "route" : config.brokenLinks,
      });

      if (!resolved.exists || resolved.note.route === sourceNote.route)
        continue;

      const existing = backlinks.get(resolved.note.route) ?? [];
      existing.push({
        source: sourceNote,
        label: sourceNote.basename,
      });
      backlinks.set(resolved.note.route, existing);
    }
  }

  return backlinks;
}

function convertWikilinks(
  markdown,
  note,
  index,
  config,
  referencedAssets,
  assetMap,
) {
  return markdown.replace(
    /(!)?\[\[([^\]\n]+)\]\]/g,
    (raw, embedMarker, rawTarget) => {
      const link = {
        raw,
        isEmbed: Boolean(embedMarker),
        ...parseWikiTarget(rawTarget),
      };

      /*console.log(
        `[DEBUG convertWikilinks] Found wikilink: "${raw}" (target: "${link.target}", isEmbed: ${link.isEmbed})`,
      );*/

      const resolved = resolveWikiLink(link, note, index, config);

      if (resolved.preserve) return raw;

      if (link.isEmbed) {
        if (isAssetTarget(link.target) && referencedAssets) {
          referencedAssets.add(path.basename(link.target).toLowerCase());
        }
        return convertEmbed(
          link,
          resolved,
          note,
          config,
          referencedAssets,
          assetMap,
        );
      }

      if (!resolved.exists) {
        return `${escapeMarkdownLinkText(resolved.label)}`;
      }

      // Return proper Markdown link with the resolved route and label
      return `[${escapeMarkdownLinkText(resolved.label)}](${resolved.route})`;
    },
  );
}

function convertEmbed(
  link,
  resolved,
  sourceNote,
  config,
  referencedAssets,
  assetMap,
) {
  if (isAssetTarget(link.target)) {
    const assetOutDirName = config?.assets?.outDir || "assets";
    const filename = path.basename(link.target).toLowerCase();

    let subPath = filename;
    if (config.assets?.preserveFilenames && assetMap) {
      const match = assetMap.get(filename);
      if (match) subPath = match.relativePath;
      else console.warn(`[Warning] Asset "${filename}" not found in vault map`);
    }

    const assetPath = encodeURI(`/${assetOutDirName}/${slash(subPath)}`);
    const alt = link.alias || path.basename(link.target);

    // Check if the alias contains dimensions like "308x308" or "308"
    let width = "";
    let height = "";
    let cleanAlt = alt;

    const dimensionMatch = alt.match(/^(\d+)(?:x(\d+))?$/);
    if (dimensionMatch) {
      width = dimensionMatch[1];
      height = dimensionMatch[2] || ""; // if only width is given (e.g. |308)
      cleanAlt = path.basename(link.target); // fallback alt if only dimensions were passed
    }

    const dimensionAttrs = [
      width ? `data-width="${width}"` : "",
      height ? `data-height="${height}"` : "",
    ]
      .filter(Boolean)
      .join(" ");

    const attributes = [
      `src="${escapeHtml(assetPath)}"`,
      `alt="${escapeHtml(cleanAlt)}"`,
      dimensionAttrs,
    ]
      .filter(Boolean)
      .join(" ");

    const image = config.assets.customImageComponent
      ? `<${config.assets.customImageComponent} ${attributes} />`
      : `<img ${attributes} />`;

    return config.assets.wrapperElement
      ? `<div class="${escapeHtml(config.assets.wrapperElement)}">${image}</div>`
      : image;
  }

  if (!resolved.exists) {
    return `${escapeMarkdownLinkText(resolved.label)}`;
  }

  return `<div class="obsidian-note-embed" data-source="${escapeHtml(sourceNote.relativePath)}"><a href="${resolved.route}">${escapeHtml(resolved.label)}</a></div>`;
}

/** CALLOUTS **/

function convertCallouts(markdown, config) {
  const document = parseCalloutDocument(markdown);
  return renderCalloutDocument(document, config);
}

/**
 * Parse Obsidian callouts into a nested document tree.
 *
 * A callout node contains an ordered `content` array which can contain
 * both normal Markdown lines and nested callout nodes. This preserves
 * the original position of nested callouts.
 *
 * @param {string} markdown - The Markdown content containing callouts.
 * @returns {Array} - The parsed document tree.
 */
function parseCalloutDocument(markdown) {
  const lines = markdown.split("\n");
  const document = [];
  const stack = [];

  let skippedSecretDepth = null;

  for (const line of lines) {
    const blockquoteDepth = getBlockquoteDepth(line);
    const callout = parseCalloutLine(line);

    /*
     * Secret callouts and everything nested inside them are skipped.
     *
     * We stop skipping once the blockquote depth becomes shallower
     * than the secret callout.
     */
    if (skippedSecretDepth !== null) {
      if (blockquoteDepth >= skippedSecretDepth) {
        continue;
      }

      skippedSecretDepth = null;
    }

    /*
     * A callout starts a new node.
     */
    if (callout) {
      closeCalloutsForNewCallout(stack, callout.depth);

      /*
       * Secret callouts are never added to the document tree.
       */
      if (callout.type.toLowerCase() === "secret") {
        skippedSecretDepth = callout.depth;
        continue;
      }

      const node = createCalloutNode(callout);

      appendNode(stack, document, node);
      stack.push(node);

      continue;
    }

    /*
     * Remove callouts whose blockquote depth is deeper than
     * the current line.
     *
     * Important: use `>` here, not `>=`.
     *
     * A line at the same depth still belongs to the current callout.
     */
    closeCalloutsForContent(stack, blockquoteDepth);

    /*
     * No active callout means this is normal document content.
     */
    if (stack.length === 0) {
      document.push(line);
      continue;
    }

    /*
     * The current line belongs to the active callout.
     *
     * Remove the blockquote prefixes belonging to the current
     * callout hierarchy while preserving any deeper blockquote
     * that is actual Markdown content.
     */
    const current = stack.at(-1);

    current.content.push(stripBlockquotes(line, current.depth));
  }

  return document;
}

/**
 * Parse an Obsidian callout declaration.
 *
 * Examples:
 *
 * > [!story] Story
 * > > [!musicbox] Music
 * > > > [!warning]- Warning
 */
function parseCalloutLine(line) {
  const match = line.match(
    /^(?<prefix>(?:>\s*)+)\s*\[\s*\!(?<type>[\w-]+)\s*\](?<marker>[+\-]?)?\s*(?<title>.*)$/,
  );

  if (!match) {
    return null;
  }

  return {
    depth: getBlockquoteDepth(match.groups.prefix),
    type: match.groups.type,
    marker: match.groups.marker ?? "",
    title: match.groups.title.trim(),
  };
}

function createCalloutNode(callout) {
  return {
    kind: "callout",
    depth: callout.depth,
    type: callout.type,
    marker: callout.marker,
    title: callout.title,
    content: [],
  };
}

/**
 * Add a node to either the current callout or the document.
 */
function appendNode(stack, document, node) {
  if (stack.length === 0) {
    document.push(node);
    return;
  }

  stack.at(-1).content.push(node);
}

/**
 * When a new callout starts, anything at the same or deeper
 * nesting level is no longer its parent.
 *
 * Example:
 *
 * depth 1: Story
 * depth 2: Note
 * depth 2: Warning
 *
 * When Warning starts, Note is popped.
 */
function closeCalloutsForNewCallout(stack, depth) {
  while (stack.length > 0 && stack.at(-1).depth >= depth) {
    stack.pop();
  }
}

/**
 * When processing normal content, only pop callouts that are
 * deeper than the current line.
 *
 * Example:
 *
 * depth 1: Story
 * depth 2: Note
 * depth 1: Back to story
 *
 * Note is popped, but Story remains open.
 */
function closeCalloutsForContent(stack, depth) {
  while (stack.length > 0 && stack.at(-1).depth > depth) {
    stack.pop();
  }
}

function getBlockquoteDepth(value) {
  return (value.match(/>/g) ?? []).length;
}

/**
 * Remove `count` blockquote prefixes.
 *
 * For example:
 *
 * stripBlockquotes("> > Hello", 2)
 * -> "Hello"
 *
 * stripBlockquotes("> > > Hello", 2)
 * -> "> Hello"
 */
function stripBlockquotes(line, count) {
  let result = line;

  for (let i = 0; i < count; i++) {
    result = result.replace(/^>\s?/, "");
  }

  return result;
}

function isFigureCalloutType(type) {
  const normalized = (type ?? "").trim().toLowerCase();
  return normalized === "figure" || normalized.startsWith("figure-");
}

function getFigureClasses(type) {
  const normalized = (type ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");
  const classes = ["figure"];

  if (normalized && normalized !== "figure") {
    classes.push(normalized);
  }

  return classes;
}

function renderFigure(node, config) {
  const classes = getFigureClasses(node.type);
  const classAttr = `class="${escapeHtml(classes.join(" "))}"`;

  const items = [];

  if (node.title) {
    items.push(node.title);
  }

  for (const part of node.content) {
    if (typeof part === "string") {
      if (part.trim() !== "") {
        items.push(part.trim());
      }
    } else {
      items.push(renderNode(part, config));
    }
  }

  if (items.length === 0) {
    return `<figure ${classAttr}></figure>`;
  }

  const [mediaPart, ...captionParts] = items;
  const captionText = captionParts.join("\n\n").trim();

  const lines = [`<figure ${classAttr}>`, "", mediaPart];

  if (captionText) {
    lines.push("", "<figcaption>", "", captionText, "", "</figcaption>");
  }

  lines.push("", "</figure>");

  return lines.join("\n");
}

function renderNode(node, config) {
  if (isFigureCalloutType(node.type)) {
    return renderFigure(node, config);
  }

  return renderCallout(node, config);
}

/**
 * Render all document nodes.
 */
function renderCalloutDocument(document, config) {
  return document
    .map((node) => {
      if (typeof node === "string") {
        return node;
      }

      return renderNode(node, config);
    })
    .reduce((result, rendered, index) => {
      if (index === 0) return rendered;

      const previousIsCallout =
        typeof document[index - 1] !== "string" ||
        result.trimEnd().endsWith(":::") ||
        result.trimEnd().endsWith("</figure>");
      const currentIsCallout = typeof document[index] !== "string";

      /*
       * A callout always needs a blank line before/after it,
       * otherwise VitePress won't close the block and following
       * content (e.g. headings) renders inside it.
       */
      const separator = previousIsCallout || currentIsCallout ? "\n\n" : "\n";

      return `${result}${separator}${rendered}`;
    }, "");
}

/**
 * Render a single callout.
 */
function renderCallout(node, config) {
  const fenceLength = getFenceLength(node);
  const fence = createFence(fenceLength);

  const calloutTypeValue = createCalloutType(node, config);
  const content = renderCalloutContent(node, config);

  const callout = [`${fence} ${calloutTypeValue}`, content, fence]
    .filter((line, index, array) => {
      return index === 0 || index === array.length - 1 || line !== "";
    })
    .join("\n");

  if (!config?.callouts?.wrap) {
    return callout;
  }

  return wrapCallout(callout, node, config);
}

/**
 * Render the contents of a callout while preserving the original
 * ordering of normal lines and nested callouts.
 */
function renderCalloutContent(node, config) {
  return node.content
    .map((item) => {
      if (typeof item === "string") {
        return item;
      }

      return renderNode(item, config);
    })
    .join("\n")
    .trim();
}

/**
 * Determine the VitePress callout type and label.
 */
function createCalloutType(node, config) {
  const foldable = node.marker === "-" || node.marker === "+";

  const vpType = foldable ? "details" : calloutType(node.type, config);

  const label = createCalloutLabel(node.type, node.title, foldable, config);

  return `${vpType}${label}`;
}

/**
 * Calculate the required VitePress fence length.
 *
 * The deepest callout uses :::
 * Its parent uses ::::
 * Its parent uses :::::
 * etc.
 */
function getFenceLength(node) {
  if (node.content.every((item) => typeof item === "string")) {
    return 3;
  }

  const childFenceLengths = node.content
    .filter((item) => typeof item !== "string")
    .map(getFenceLength);

  if (childFenceLengths.length === 0) {
    return 3;
  }

  return Math.max(...childFenceLengths) + 1;
}

function createFence(length) {
  return ":".repeat(length);
}

function createCalloutLabel(type, title, foldable, config) {
  const { typeAsLabelFallback, prettifyLabels = true } = config?.callouts ?? {};

  if (title) {
    return ` ${title}`;
  }

  if (foldable || typeAsLabelFallback) {
    return ` ${labelFromType(type, prettifyLabels)}`;
  }

  if (isKnownCalloutType(type, config)) {
    return "";
  }

  return ` ${labelFromType(type, prettifyLabels)}`;
}

function hasDefaultTitleClass(node) {
  const normalizedType = node.type.trim().toLowerCase();
  const normalizedTitle = node.title.trim().toLowerCase();

  return !normalizedTitle || normalizedTitle === normalizedType;
}

function wrapCallout(content, node, config) {
  const classes = ["callout", `callout-${node.type}`];

  if (node.marker === "+") {
    classes.push("open");
  }

  if (hasDefaultTitleClass(node)) {
    classes.push("default-title");
  }

  const prettify = config?.callouts?.prettifyLabels ?? true;
  const label = labelFromType(node.type, prettify);

  return [
    `<div class="${classes.join(" ")}" data-label="${escapeHtml(label)}">`,
    "",
    content,
    "",
    "</div>",
  ].join("\n");
}

function calloutTypeMapping() {
  return {
    note: "info",
    info: "info",
    todo: "info",
    tip: "tip",
    success: "tip",
    question: "details",
    warning: "warning",
    failure: "danger",
    danger: "danger",
    bug: "danger",
    example: "details",
    quote: "details",
  };
}

function labelFromType(type, prettify) {
  return prettify ? prettifyType(type) : type;
}

function calloutType(type, config) {
  const fallbackCalloutType = config?.callouts?.fallbackType ?? "info";

  return calloutTypeMapping()[type.toLowerCase()] ?? fallbackCalloutType;
}

function isKnownCalloutType(type, config) {
  const mapping = calloutTypeMapping();

  return Object.prototype.hasOwnProperty.call(mapping, type.toLowerCase());
}

function prettifyType(type) {
  // 'musicbox' -> 'Musicbox', 'my-cool-type' -> 'My Cool Type'
  return type
    .split(/[-_]/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

/** BACKLINKS **/

function appendBacklinks(markdown, note, backlinks, config) {
  const links = backlinks.get(note.route) ?? [];
  if (links.length === 0) return markdown;

  const uniqueLinks = [
    ...new Map(links.map((link) => [link.source.route, link])).values(),
  ].sort((a, b) => a.label.localeCompare(b.label));

  const heading = config.backlinks?.heading ?? "Backlinks";
  const section = [
    "",
    `## ${heading}`,
    "",
    // Format as a proper Markdown link using the source note's route
    ...uniqueLinks.map(
      (link) =>
        `- [${escapeMarkdownLinkText(link.label)}](${link.source.route})`,
    ),
  ].join("\n");

  return `${markdown.trimEnd()}\n${section}\n`;
}

function isAssetTarget(target) {
  return /\.(png|jpe?g|gif|webp|svg|pdf|mp3|mp4|wav|mov)$/i.test(target);
}

function escapeMarkdownLinkText(value) {
  return String(value).replace(/[[\]]/g, "\\$&");
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
