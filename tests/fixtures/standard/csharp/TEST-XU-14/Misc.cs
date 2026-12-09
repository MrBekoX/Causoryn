using Xunit;
namespace Calc.Tests;

public static class StaticHolder
{
    [Fact] public static void InStaticClass() { }
}

public class AsyncVoid
{
    [Fact] public async void AsyncVoidFact() { await Task.Delay(1); }
    [Fact] public async Task AsyncTask() { await Task.Delay(1); }
}
