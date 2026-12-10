using System;
using static Util.Calc;
using Alias = Util.Calc;
namespace App
{
    public class Use
    {
        public int One() { return Add(1, 2); }
        public int Two() { return Alias.Add(3, 4); }
    }
}
