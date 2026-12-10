using System;
namespace Del
{
    public class Calc
    {
        public int Twice(int x) { return x * 2; }
        public int Apply(int x)
        {
            Func<int, int> f = Twice;
            return f(x);
        }
    }
}
