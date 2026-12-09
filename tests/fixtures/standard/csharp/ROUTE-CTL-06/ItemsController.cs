using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class ItemsController : ControllerBase
{
    [HttpGet]
    [HttpPost]
    public IActionResult Both() => Ok();

    [HttpGet("a")]
    [HttpGet("b")]
    public IActionResult TwoTemplates() => Ok();

    [HttpGet("c")]
    [HttpDelete("d")]
    public IActionResult Mixed() => Ok();
}
