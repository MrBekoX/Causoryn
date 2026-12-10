using System;
namespace Ctor
{
    public class Account
    {
        public Account() { }
        public Account(string owner) { Owner = owner; }
        public string Owner { get; }
    }
    public class Bank
    {
        public Account Open() { return new Account(); }
        public Account Open(string o) { return new Account(o); }
    }
}
