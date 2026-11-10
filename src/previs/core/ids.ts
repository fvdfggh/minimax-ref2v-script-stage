import { uid } from '../../core/id'

/** 编号风格沿用上游：`shot-ab12cd34` */
export function newId(prefix: string): string {
  return `${prefix}-${uid().slice(0, 8)}`
}

export function token(len = 7): string {
  return uid().slice(0, len)
}
