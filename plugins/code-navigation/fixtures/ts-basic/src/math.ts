export function add(a: number, b: number): number {
  return a + b;
}

export interface Shape {
  area(): number;
}

export class Square implements Shape {
  constructor(readonly side: number) {}
  area(): number {
    return this.side * this.side;
  }
}

/** A text search for "add" also finds this comment. */
export const ZERO = add(0, 0);
