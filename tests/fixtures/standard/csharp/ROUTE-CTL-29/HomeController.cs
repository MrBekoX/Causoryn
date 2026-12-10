using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

public class HomeController : Controller
{
    public IActionResult Index() => Content("home");
    public IActionResult About() => Content("about");
}
