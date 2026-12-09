using NUnit.Framework;
namespace Calc.Tests;

public class StaticTests
{
    [OneTimeSetUp] public void Init() { }
    [SetUp] public void Before() { }
    [TearDown] public void After() { }
    [Test] public static void StaticTest() { }
    [Test] public void NeedsData(int x) { }
}
