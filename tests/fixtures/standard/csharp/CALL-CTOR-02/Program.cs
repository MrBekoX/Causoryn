using System;
namespace Ctor2
{
    public record Point(int X, int Y);
    public struct Size { public int W; public Size(int w) { W = w; } }
    public class Canvas
    {
        public Point Make() { Point p = new(1, 2); return p; }
        public Size Measure() { return new Size(3); }
    }
}
