package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target({ElementType.METHOD, ElementType.TYPE, ElementType.ANNOTATION_TYPE})
@Retention(RetentionPolicy.RUNTIME)
@RequestMapping
public @interface Base {
  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] value() default {};
  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] path() default {};
}
