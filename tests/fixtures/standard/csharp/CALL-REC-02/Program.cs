using System;
namespace Rec2
{
    public record Money(decimal Amount, string Currency);
    public class Ledger
    {
        public bool Same(Money a, Money b) { return a.Equals(b) && a.GetHashCode() == b.GetHashCode(); }
        public string Show(Money m) { return m.ToString(); }
    }
}
