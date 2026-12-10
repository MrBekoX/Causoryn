using System;
namespace Sa
{
    public interface IMake<T> { static abstract T Make(); }
    public class Widget : IMake<Widget> { public static Widget Make() { return new Widget(); } }
    public static class Factory
    {
        public static T Build<T>() where T : IMake<T> { return T.Make(); }
    }
    public static class Program { public static void Main() { Widget w = Factory.Build<Widget>(); Console.WriteLine(w != null); } }
}
