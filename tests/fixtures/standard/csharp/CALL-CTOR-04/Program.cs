using System;
namespace Ctor4
{
    public class Pool<T> where T : new()
    {
        public T Rent() { return new T(); }
    }
}
