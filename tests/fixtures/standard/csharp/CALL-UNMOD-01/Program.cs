using System;
namespace Unm
{
    public struct Money
    {
        public int Cents;
        public static Money operator +(Money a, Money b) { return Make(a.Cents + b.Cents); }
        public static Money Make(int c) { Money m; m.Cents = c; return m; }
    }
    public class Table
    {
        private int[] _d = new int[3];
        public int this[int i] { get { return Read(i); } set { Write(i, value); } }
        private int Read(int i) { return _d[i]; }
        private void Write(int i, int v) { _d[i] = v; }
        ~Table() { Cleanup(); }
        private void Cleanup() { }
    }
}
