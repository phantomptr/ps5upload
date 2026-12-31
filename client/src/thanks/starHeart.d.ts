export interface Star {
  x: number;
  y: number;
  tone: number;
}
export function starsOf(n: number): Star[];
export interface StarHeart {
  light(i: number | null): void;
  pause(on: boolean): void;
  end(): void;
}
export function drawStarHeart(
  host: HTMLElement,
  of: { names: readonly string[]; anonymous?: number; rest?: string; still?: boolean },
): StarHeart;
