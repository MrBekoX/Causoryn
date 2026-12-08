package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class B { @GetMapping("/b") public String go() { return ""; } }
