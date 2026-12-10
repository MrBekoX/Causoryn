using System;
namespace Del3
{
    public delegate int Operation(int x);
    public class Calc
    {
        public int Twice(int x) { return x * 2; }
        public int Apply(int x)
        {
            Operation op = Twice;
            return op(x);
        }
    }
}
