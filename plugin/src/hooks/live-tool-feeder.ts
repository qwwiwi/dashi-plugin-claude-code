export const TASK_TOOLS = ['TaskCreate', 'TaskUpdate', 'TodoWrite'] as const

// Keep full inputs for the existing live step renderer.
export const LIVE_STEP_TOOLS = [
  'Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch',
  'Agent', 'Task', ...TASK_TOOLS, 'Skill',
] as const

const FULL_INPUT_TOOLS: ReadonlySet<unknown> = new Set(LIVE_STEP_TOOLS)

export function isFullInputLiveTool(tool: unknown): boolean {
  return FULL_INPUT_TOOLS.has(tool) || (typeof tool === 'string' && tool.startsWith('mcp__'))
}
