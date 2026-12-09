using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

public class MissingClassAttribute
{
    [TestMethod] public void NotDiscovered() { }
}

[TestClass]
public class WithClassAttribute
{
    [TestMethod] public void Discovered() { }
}
