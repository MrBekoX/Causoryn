using System;
namespace Pm
{
    public partial class Entity
    {
        partial void OnSaving() { Audit(); }
        private void Audit() { Console.WriteLine("audit"); }
    }
}
