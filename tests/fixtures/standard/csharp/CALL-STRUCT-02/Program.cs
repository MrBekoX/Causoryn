using System;
namespace Str2
{
    public struct Size { public int W; public Size(int w) { W = w; } }
    public enum Mode { A, B }
    public class Use
    {
        public Size Empty() { return new Size(); }
        public Size One() { return new Size(1); }
        public string Name(Mode m) { return m.ToString(); }
        public DateTime Epoch() { return new DateTime(); }
    }
}
