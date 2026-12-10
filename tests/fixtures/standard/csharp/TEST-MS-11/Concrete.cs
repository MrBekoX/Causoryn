using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

[TestClass]
public class BaseTests { [TestMethod] public void Shared() { } }

[TestClass]
public class DerivedTests : BaseTests { [TestMethod] public void Extra() { } }
