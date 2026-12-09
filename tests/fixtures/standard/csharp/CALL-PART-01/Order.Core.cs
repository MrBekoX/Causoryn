using System;
namespace Part
{
    public partial class Order
    {
        public decimal Total() { return Sum() + Tax(); }
        private decimal Sum() { return 10m; }
    }
}
