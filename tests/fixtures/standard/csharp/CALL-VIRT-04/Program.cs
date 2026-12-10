using System;
using System.Collections.Generic;
namespace Pay
{
    public abstract class Gateway { public abstract decimal Fee(decimal amount); }
    public class Card : Gateway { public override decimal Fee(decimal amount) { return amount * 0.03m; } }
    public class Bank : Gateway { public override decimal Fee(decimal amount) { return 1m; } }
    public class Checkout
    {
        private readonly List<Gateway> _gateways;
        public Checkout() { _gateways = new List<Gateway> { new Card(), new Bank() }; }
        public decimal Total(decimal amount)
        {
            decimal t = 0;
            foreach (Gateway g in _gateways) { t += g.Fee(amount); }
            return t;
        }
    }
    public static class Program { public static void Main() { Console.WriteLine(new Checkout().Total(100m)); } }
}
