package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping(value = {"/a", "/b"})
public class A {
  @RequestMapping(value = {"/x", "/y"}, method = {RequestMethod.DELETE}) public void d() { }
}
