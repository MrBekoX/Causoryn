using System;
using System.Collections.Generic;
namespace Repos
{
    public class User { public string Name = "u"; }
    public abstract class Repository<T>
    {
        protected readonly List<T> Items;
        protected Repository() { Items = new List<T>(); }
        public void Add(T item) { Items.Add(item); }
        public int Count() { return Items.Count; }
    }
    public class UserRepository : Repository<User> { }
    public class Service
    {
        private readonly UserRepository _repo;
        public Service() { _repo = new UserRepository(); }
        public int Register(string name) { _repo.Add(new User { Name = name }); return _repo.Count(); }
    }
}
