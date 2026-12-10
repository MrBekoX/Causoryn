namespace Part
{
    public partial class Order
    {
        private decimal Tax() { return Sum() * 0.2m; }
    }
}
