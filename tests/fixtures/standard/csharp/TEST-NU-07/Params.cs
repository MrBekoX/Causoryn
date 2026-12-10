using NUnit.Framework;
namespace Calc.Tests;

public class ParamTests
{
    [Test] public void ValuesTest([Values(1, 2, 3)] int x) { }
    [Test] public void RangeTest([Range(1, 3)] int x) { }
    [TestCase(5)] public void OnlyTestCase(int x) { }
}
