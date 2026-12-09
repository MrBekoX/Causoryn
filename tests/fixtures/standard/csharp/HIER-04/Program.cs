using System;
using System.Collections.Generic;
namespace H4
{
    public interface IRepo<T> { }
    public abstract class Entity<TId> { }
    public class User : Entity<int>, IRepo<User> { }
    public class Names : List<string> { }
}
