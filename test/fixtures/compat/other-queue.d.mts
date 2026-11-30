export interface OtherSlot { index: number; bypassed: boolean; fd: number; release: () => void }
export function acquireSlot(dir: string, o: { budget: number; from?: number; label?: string }): OtherSlot | null
export function stampHolder(fd: number, label?: string, pid?: number): void
