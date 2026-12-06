/**
 * @mekong/mekong-tasks — Recipe loader and types for recipe execution.
 */

import { readFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

export interface MarkdownStep {
  order: number;
  title: string;
  command: string;
  description?: string;
}

export interface DagCommand {
  id: string;
  args: string;
}

export interface DagGroup {
  commands: DagCommand[];
}

export interface MarkdownRecipe {
  name: string;
  description: string;
  format: 'markdown';
  platforms?: string[];
  steps: MarkdownStep[];
}

export interface JsonRecipe {
  name: string;
  description: string;
  format: 'json';
  platforms?: string[];
  dag: {
    groups: DagGroup[];
  };
}

export type Recipe = MarkdownRecipe | JsonRecipe;

/**
 * Resolve recipe file path relative to recipes directory.
 *
 * Validates that the resolved path stays within the recipes directory to
 * prevent path traversal attacks (e.g. entryPath containing `..` segments
 * or absolute paths pointing outside the allowed directory).
 */
export function resolveRecipePath(recipesDir: string, entryPath: string): string {
  // Reject absolute paths — they bypass the recipesDir boundary entirely
  if (entryPath.startsWith(sep) || /^[A-Za-z]:[/\\]/.test(entryPath)) {
    throw new Error(`Absolute recipe paths are not allowed: ${entryPath}`);
  }

  // Reject any path segment that traverses up the directory tree
  const segments = entryPath.split(/[/\\]/);
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Path traversal not allowed: ${entryPath}`);
    }
  }

  const resolved = resolve(recipesDir, entryPath);
  const recipesDirReal = realpathSync(recipesDir);
  const resolvedReal = realpathSync(resolved);

  const recipesDirWithSep = recipesDirReal.endsWith(sep) ? recipesDirReal : recipesDirReal + sep;

  if (!resolvedReal.startsWith(recipesDirWithSep) && resolvedReal !== recipesDirReal) {
    throw new Error(`Recipe path escapes recipes directory: ${entryPath}`);
  }

  return resolved;
}

/**
 * Load a recipe from file path.
 */
export async function loadRecipe(absPath: string): Promise<Recipe> {
  if (!existsSync(absPath)) {
    throw new Error(`Recipe file not found: ${absPath}`);
  }

  const content = await readFile(absPath, 'utf8');

  try {
    const parsed = JSON.parse(content);
    if (parsed.format === 'json' && parsed.dag) {
      return parsed as JsonRecipe;
    }
  } catch {
    // Not JSON, treat as markdown
  }

  // Parse markdown recipe (simplified)
  const lines = content.split('\n');
  const name = lines.find((l) => l.startsWith('# '))?.replace('# ', '').trim() || 'untitled';
  const description = lines.find((l) => l.startsWith('## '))?.replace('## ', '').trim() || '';
  const platformsMatch = content.match(/platforms:\s*\[([^\]]+)\]/);
  const platforms = platformsMatch
    ? platformsMatch[1].split(',').map((s) => s.trim().replace(/['"]/g, ''))
    : [];

  const steps: MarkdownStep[] = [];
  let order = 0;
  for (const line of lines) {
    const cmdMatch = line.match(/^\s*[-*+]\s*(.+)$/);
    if (cmdMatch) {
      order++;
      steps.push({
        order,
        title: cmdMatch[1].slice(0, 50),
        command: cmdMatch[1],
      });
    }
  }

  return {
    name,
    description,
    format: 'markdown',
    platforms,
    steps,
  };
}
