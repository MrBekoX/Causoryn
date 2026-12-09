using Xunit;
namespace Calc.Tests;

public class CalcTests
{
    [Fact] public void Adds() { Assert.Equal(3, 1 + 2); }
    [Fact] public async Task AddsAsync() { await Task.Delay(1); Assert.True(true); }
    [Fact] public static void StaticFact() { Assert.True(true); }
    [Theory]
    [InlineData(1, 2)]
    [InlineData(3, 4)]
    public void Sums(int a, int b) { Assert.True(a < b); }
    public void NotATest() { }
}
