package dev.shellbell.relaysocket

import com.facebook.react.modules.websocket.WebSocketModule
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.net.InetAddress
import java.net.Socket
import javax.net.SocketFactory

/**
 * Sends each message to the relay at once. By default a small one waits until the one before it is
 * confirmed, and connecting is a run of small messages: on a slow link each wait is a round trip.
 */
class ShellbellRelaySocketModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ShellbellRelaySocket")

    OnCreate {
      WebSocketModule.setCustomClientBuilder { it.socketFactory(PromptSockets) }
    }
  }
}

private object PromptSockets : SocketFactory() {
  private val sockets = getDefault()

  private fun prompt(socket: Socket) = socket.apply { tcpNoDelay = true }

  override fun createSocket(): Socket = prompt(sockets.createSocket())

  override fun createSocket(host: String, port: Int): Socket =
    prompt(sockets.createSocket(host, port))

  override fun createSocket(host: String, port: Int, from: InetAddress, fromPort: Int): Socket =
    prompt(sockets.createSocket(host, port, from, fromPort))

  override fun createSocket(host: InetAddress, port: Int): Socket =
    prompt(sockets.createSocket(host, port))

  override fun createSocket(
    host: InetAddress,
    port: Int,
    from: InetAddress,
    fromPort: Int
  ): Socket = prompt(sockets.createSocket(host, port, from, fromPort))
}
