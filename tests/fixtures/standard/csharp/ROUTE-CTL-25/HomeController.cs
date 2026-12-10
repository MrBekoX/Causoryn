using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[Route("site/[controller]")]
public class HomeController : Controller
{
    [HttpGet("index")] public IActionResult Index() => Content("home");
    [HttpGet("about")] public IActionResult About() => Content("about");
}
