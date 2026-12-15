import { add, Square } from "./math.js";
const total: number = add(1, 2);
const sq = new Square(total);
export const result = add(total, sq.area());
// add is mentioned here too, but this is not a reference.
export const padding = "address";
