namespace App
{
    public class Main
    {
        public int Go() { return new Billing.Service().Run() + new Shipping.Service().Run(); }
    }
}
