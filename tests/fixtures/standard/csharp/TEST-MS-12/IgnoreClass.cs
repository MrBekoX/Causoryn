using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

[TestClass]
[Ignore]
public class IgnoredClass { [TestMethod] public void InIgnoredClass() { } }

[TestClass]
public class AsyncTests
{
    [TestMethod] public async Task AsyncTask() { await Task.Delay(1); }
}
