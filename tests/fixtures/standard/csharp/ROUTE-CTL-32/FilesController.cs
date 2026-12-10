using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class FilesController : ControllerBase
{
    [HttpGet("{id:int:min(1)}")] public IActionResult ById(int id) => Ok();
    [HttpGet("tree/{**path}")] public IActionResult Tree(string path) => Ok();
    [HttpGet("opt/{name?}")] public IActionResult Opt(string? name) => Ok();
}
