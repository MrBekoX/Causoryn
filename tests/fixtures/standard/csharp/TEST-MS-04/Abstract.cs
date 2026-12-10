using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

[TestClass]
public abstract class RepositoryContract
{
    [TestMethod] public void StartsEmpty() { }
    [TestMethod] public void Adds() { }
}

[TestClass]
public class MemoryRepositoryTests : RepositoryContract
{
    [TestMethod] public void MemorySpecific() { }
}

[TestClass]
public class FileRepositoryTests : RepositoryContract { }
