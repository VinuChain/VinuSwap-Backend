import { ethers } from 'hardhat'
import { constants } from 'ethers'

export default async function completeFixture() {
  const weth9 = await (await ethers.getContractFactory('WETH9')).deploy()
  const factory = await (await ethers.getContractFactory('VinuSwapFactory')).deploy()
  const router = await (await ethers.getContractFactory('MockTimeSwapRouter')).deploy(factory.address, weth9.address)

  const tokenFactory = await ethers.getContractFactory('TestERC20')
  const tokens: [any, any, any] = [
    await tokenFactory.deploy(constants.MaxUint256.div(2)), // do not use maxu256 to avoid overflowing
    await tokenFactory.deploy(constants.MaxUint256.div(2)),
    await tokenFactory.deploy(constants.MaxUint256.div(2)),
  ]

  const nftDescriptorLibraryFactory = await ethers.getContractFactory('NFTDescriptor')
  const nftDescriptorLibrary = await nftDescriptorLibraryFactory.deploy()
  const positionDescriptorFactory = await ethers.getContractFactory('NonfungibleTokenPositionDescriptor', {
    libraries: {
      NFTDescriptor: nftDescriptorLibrary.address,
    },
  })
  const nftDescriptor = await positionDescriptorFactory.deploy(
    tokens[0].address,
    // 'ETH' as a bytes32 string
    '0x4554480000000000000000000000000000000000000000000000000000000000'
  )

  const positionManagerFactory = await ethers.getContractFactory('MockTimeNonfungiblePositionManager')
  const nft = await positionManagerFactory.deploy(
    factory.address,
    weth9.address,
    nftDescriptor.address
  )

  tokens.sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1))

  return {
    weth9,
    factory,
    router,
    tokens,
    nft,
    nftDescriptor,
  }
}
