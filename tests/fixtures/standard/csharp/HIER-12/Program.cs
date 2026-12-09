using System;
namespace H12
{
    public interface Comparer { }
    public interface Disposer { }
    public class Impl : Comparer, Disposer { }
}
