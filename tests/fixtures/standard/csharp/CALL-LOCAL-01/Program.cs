using System;
namespace Loc
{
    public class Parser
    {
        public int Parse(string s)
        {
            return Digits(s);
            int Digits(string t)
            {
                int n = 0;
                foreach (char c in t) n += Value(c);
                return n;
            }
        }
        private int Value(char c) { return c - '0'; }
    }
}
