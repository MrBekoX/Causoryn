using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[Route("api/[controller]")]
public partial class PartsController
{
    [HttpGet("two")] public IActionResult Two() => Ok();
}
