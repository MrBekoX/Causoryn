using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class VerbsController : ControllerBase
{
    [HttpHead("h")] public IActionResult H() => Ok();
    [HttpOptions("o")] public IActionResult O() => Ok();
    [HttpPatch("p/{id}")] public IActionResult P(int id) => Ok();
}
