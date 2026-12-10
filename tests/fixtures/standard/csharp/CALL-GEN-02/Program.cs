using System;
namespace Res
{
    public class Result
    {
        public static Result<T> Ok<T>(T value) { return new Result<T>(value); }
        public static string Describe() { return "plain"; }
    }
    public class Result<T>
    {
        public Result(T v) { Value = v; }
        public T Value { get; }
        public static Result<T> Fail(string why) { return new Result<T>(default(T)); }
        public static string Describe() { return "generic"; }
    }
    public static class Program
    {
        public static void Main()
        {
            Console.WriteLine(Result.Describe() + Result<int>.Describe() + Result.Ok(1).Value + Result<int>.Fail("x").Value);
        }
    }
}
