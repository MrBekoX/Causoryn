using Xunit;
namespace Calc.Tests;

public class SkipTests
{
    [Fact(Skip = "not yet")] public void Skipped() { }
    [Theory(Skip = "later")] [InlineData(1)] public void SkippedTheory(int x) { }
    [Fact] public void Runs() { }
}
