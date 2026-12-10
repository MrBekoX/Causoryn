using System;
namespace Ctor3
{
    public class Entity { protected Entity(int id) { Init(id); } private void Init(int id) { } }
    public class Customer : Entity
    {
        public Customer() : this(0) { }
        public Customer(int id) : base(id) { Audit(); }
        private void Audit() { Console.WriteLine("audit"); }
    }
}
