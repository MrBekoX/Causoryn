package p

import org.springframework.core.annotation.AliasFor
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestMethod

@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
@RequestMapping(method = [RequestMethod.GET])
annotation class Pos(
    @get:AliasFor(annotation = RequestMapping::class, attribute = "path")
    vararg val paths: String = []
)

@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
@RequestMapping(method = [RequestMethod.POST], path = ["/meta"])
annotation class Dflt(
    @get:AliasFor(annotation = RequestMapping::class, attribute = "path")
    val path: Array<String> = ["/dflt"],
    @get:AliasFor(annotation = RequestMapping::class, attribute = "method")
    val method: Array<RequestMethod> = [RequestMethod.PUT]
)

@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
@RequestMapping(method = [RequestMethod.GET], path = ["/keep"])
annotation class Keep(val note: String = "")
